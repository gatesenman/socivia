import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ProviderError } from '../model.js';
import { flatten, type Adapter } from '../adapter.js';
import { checkPath, replyText } from './paths.js';

const MAX_OUT = 1024 * 1024;
const MAX_ERR = 16 * 1024;
const MAX_ARG = 100_000;
const PLACEHOLDER = '{prompt}';
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

/** Tests may shorten the smallest allowed wait. */
export const COMMAND_LIMITS = { minTimeoutSec: 5 };

function bad(message: string): never {
  throw new ProviderError(message, 'bad_request');
}

/** If the output is JSON (whole, or its last line), returns it parsed. */
function parseOutput(out: string): unknown {
  try {
    return JSON.parse(out);
  } catch {
    const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        /* keep looking */
      }
    }
  }
  return undefined;
}

/**
 * An agent that is a program on this computer: each turn starts the program the owner entered,
 * hands it the message (in place of {prompt} among the arguments, or on standard input when no
 * argument has that mark) and takes what it prints as the answer. No shell is involved, so
 * nothing in a message can turn into a command.
 */
export const command: Adapter = {
  protocol: 'command',
  title: { en: 'A program on this computer', zh: '这台电脑上的一个程序' },
  capabilities: ['ask'],
  key: 'none',
  fields: [
    { key: 'argv', kind: 'lines', label: { en: 'Start command, one argument per line', zh: '启动命令，每行一个参数' }, hint: { en: 'The first line is the program itself. Your message goes wherever a line says {prompt}; with none, it is sent on standard input. Replace any all-capitals word in a pre-filled command (AGENT, for example) with your own name. No shell is involved, so nothing in a message can run as a command.', zh: '第一行是程序本身。哪一行写 {prompt}，你的话就放在哪里；都不写就从标准输入送进去。预填命令里全大写的词（比如 AGENT）要换成你自己的名字。不经过命令行解释器，消息里的任何内容都不会被当成命令执行。' }, placeholder: 'my-agent\nrun\n{prompt}' },
    { key: 'replyPath', label: { en: 'Field of the output that holds the answer (optional)', zh: '回答在输出的哪个字段（可不填）' }, hint: { en: 'Only if the program prints JSON, for example result.text. Left empty, the whole output is the answer.', zh: '程序输出 JSON 时才填，比如 result.text。不填就把输出原样当作回答。' }, placeholder: 'result.text' },
    { key: 'cwd', label: { en: 'Folder to run it in (optional)', zh: '在哪个文件夹里运行（可不填）' }, hint: { en: 'Write the full path.', zh: '要写完整路径。' } },
  ],
  validate(config) {
    const argv = Array.isArray(config.argv) ? config.argv.map((a) => String(a)) : [];
    if (!argv.length || !argv[0].trim()) bad('Enter the program to start, one argument per line. The first line is the program itself.');
    if (argv.length > 60 || argv.some((a) => a.length > 4000 || a.includes('\0'))) bad('That command is too long.');
    if (argv[0].includes(PLACEHOLDER)) bad('The first line must be the program, not the message.');
    const cwd = String(config.cwd ?? '').trim();
    if (cwd && (!path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory())) bad('The working folder must be an existing folder, written as a full path.');
    let replyPath = '';
    try {
      replyPath = checkPath(config.replyPath);
    } catch (e) {
      bad((e as Error).message);
    }
    const timeoutSec = Math.min(Math.max(Number(config.timeoutSec) || 120, COMMAND_LIMITS.minTimeoutSec), 1800);
    return { argv: [argv[0].trim(), ...argv.slice(1)], cwd, replyPath, timeoutSec };
  },
  currentModel: (ctx) => path.basename(String((ctx.partner.config.argv as string[])[0] ?? '')),
  chat(ctx, req) {
    const cfg = ctx.partner.config as { argv: string[]; cwd: string; replyPath: string; timeoutSec: number };
    const name = ctx.partner.name;
    let prompt = flatten(req);
    const inArgs = cfg.argv.some((a) => a.includes(PLACEHOLDER));
    if (inArgs && prompt.length > MAX_ARG) throw new ProviderError(`${name}: this message is too long to pass as an argument. Remove {prompt} from the command so it is sent on standard input instead.`, 'bad_request');
    // A message that starts with a dash must not be read as an option by the program.
    const args = cfg.argv.slice(1).map((a) => (a === PLACEHOLDER && prompt.startsWith('-') ? ` ${prompt}` : a.split(PLACEHOLDER).join(prompt)));
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('HOMENODE_')) delete env[k];

    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(cfg.argv[0], args, { shell: false, cwd: cfg.cwd || undefined, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        return reject(new ProviderError(`${name}: could not start the program (${(e as Error).message}).`, 'not_configured'));
      }
      let out = '';
      let err = '';
      let over = false;
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        done(() => reject(new ProviderError(`${name}: the program did not finish within ${cfg.timeoutSec} seconds and was stopped.`, 'network')));
      }, cfg.timeoutSec * 1000);
      child.stdout.setEncoding('utf8').on('data', (d: string) => {
        if (out.length + d.length > MAX_OUT) {
          over = true;
          child.kill('SIGKILL');
        } else out += d;
      });
      child.stderr.setEncoding('utf8').on('data', (d: string) => {
        if (err.length < MAX_ERR) err += d;
      });
      child.on('error', (e: NodeJS.ErrnoException) =>
        done(() => reject(new ProviderError(e.code === 'ENOENT' ? `${name}: the program "${cfg.argv[0]}" was not found on this computer.` : `${name}: could not start the program (${e.code ?? e.message}).`, 'not_configured'))),
      );
      child.on('close', (code) =>
        done(() => {
          if (over) return reject(new ProviderError(`${name}: the program printed more than this app accepts and was stopped.`, 'server'));
          if (code !== 0) return reject(new ProviderError(`${name}: the program ended with an error (code ${code})${err.trim() ? `: ${err.replace(ANSI, '').trim().slice(-300)}` : '.'}`, 'server'));
          const clean = out.replace(ANSI, '').replace(/\r\n/g, '\n').trim();
          let text = clean;
          if (cfg.replyPath) {
            const found = replyText(parseOutput(clean), cfg.replyPath);
            if (found === null) return reject(new ProviderError(`${name}: the program's output has no "${cfg.replyPath}" field.`, 'server'));
            text = found;
          }
          resolve({ text, model: path.basename(cfg.argv[0]), tokensIn: 0, tokensOut: 0 });
        }),
      );
      child.stdin.on('error', () => undefined);
      if (!inArgs) child.stdin.write(prompt);
      child.stdin.end();
    });
  },
};
