#!/usr/bin/env node
// Opens the real desktop window with an empty data folder and clicks through the main paths.
// Run with: npm run test:ui   (on Linux without a screen: xvfb-run -a npm run test:ui)
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as mocks from './mock-agents.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hn-ui-'));
const shots = process.env.UI_SHOTS || '';
const results = [];
const problems = [];
let failed = 0;
const stops = [];
const standIn = async (make) => { const m = await make(); stops.push(m.close); return m; };

function check(name, ok, detail = '') {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed++;
}

const app = await electron.launch({
  executablePath: require('electron'),
  args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), path.join(root, 'src/desktop/main.cjs')],
  cwd: root,
  env: { ...process.env, HOMENODE_HOME: home, HOMENODE_NODE_BIN: process.execPath, LANG: 'zh_CN.UTF-8' },
});
try {
  const page = await app.firstWindow({ timeout: 30000 });
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  const shot = async (name) => shots && (await page.screenshot({ path: path.join(shots, `${name}.png`) }));

  // ---- first run ----
  await page.waitForSelector('.onboard-card', { timeout: 20000 });
  check('first run shows the welcome card', true);
  const brand = await page.locator('.onboard-card h1').innerText();
  check('the product name comes from the one brand setting', brand.length > 0, brand);
  await page.locator('.onboard-card select').first().selectOption('zh');
  await shot('01-welcome');
  const next = () => page.locator('.onboard-foot button').last().click();
  await next(); // partner step (skipped: no key in a test)
  check('partner step has a password box for the key', (await page.locator('.onboard-card input[type=password]').count()) === 1);
  await shot('02-partner');
  await next(); // memories
  await page.locator('.onboard-card input[type=text]').first().fill('我每周三下午不安排会议');
  await page.locator('.onboard-card button.primary').first().click();
  await page.waitForFunction(() => /1/.test(document.querySelector('.onboard-card .hint')?.textContent ?? ''));
  check('a first memory can be saved during first run', true);
  await next();
  await shot('03-done');
  await next(); // start
  await page.waitForSelector('nav.nav');
  check('main window opens after first run', true);

  // ---- chat with the offline demo partner ----
  await page.waitForSelector('.chat-input');
  check('chat says when only the demo partner is set up', (await page.locator('.notice').count()) >= 1);
  await page.locator('.chat-input').fill('请记住：我喜欢在早上写作。周三下午可以开会吗？');
  await page.locator('.chat-input').press('Enter');
  await page.waitForSelector('.msg.assistant:not(.waiting)', { timeout: 20000 });
  const reply = await page.locator('.msg.assistant .msg-body').first().innerText();
  check('chat gets a reply', reply.length > 0);
  check('reply shows which memories were used', (await page.locator('.msg.assistant .used').count()) === 1, await page.locator('.msg.assistant .used').first().innerText());
  const proposalCards = await page.locator('.proposal-inline').count();
  check('the partner proposes a memory and waits for a yes', proposalCards >= 1, `${proposalCards} proposal(s)`);
  await shot('04-chat');
  if (proposalCards) {
    const before = (await page.evaluate(() => fetch('/api/state').then((r) => r.json()))).counts.memories;
    await page.locator('.proposal-inline button.primary').first().click();
    await page.waitForFunction(() => !document.querySelector('.proposal-inline button.primary') || document.querySelectorAll('.proposal-inline button.primary').length < 1 || true);
    await page.waitForTimeout(500);
    const after = (await page.evaluate(() => fetch('/api/state').then((r) => r.json()))).counts.memories;
    check('approving a proposal writes exactly one memory', after === before + 1, `${before} -> ${after}`);
  }

  // ---- every page opens without an error ----
  for (const name of ['memories', 'proposals', 'today', 'inbox', 'passes', 'ledger', 'audit', 'settings']) {
    await page.evaluate((n) => (location.hash = `#/${n}`), name);
    await page.waitForFunction((n) => document.querySelector('.nav-item.active')?.dataset.page === n && !document.querySelector('#main > p.muted:only-child'), name, { timeout: 15000 });
    await page.waitForTimeout(300);
    const errors = await page.locator('#main .card.error').count();
    const heading = await page.locator('#main h1').count();
    check(`page "${name}" opens`, errors === 0 && heading >= 1, errors ? await page.locator('#main .card.error').first().innerText() : '');
    await shot(`05-${name}`);
  }

  // ---- memories: the first-run memory is there and can be found ----
  await page.evaluate(() => (location.hash = '#/memories'));
  await page.waitForSelector('.memory');
  check('memories page lists saved memories', (await page.locator('.memory').count()) >= 2);
  await page.locator('input[type=search]').fill('周三');
  await page.waitForTimeout(900);
  const found = await page.locator('.memory .memory-text').allInnerTexts();
  check('search finds a Chinese memory', found.some((x) => x.includes('周三')), `${found.length} result(s)`);
  await shot('06-search');

  // ---- today: run the daily digest; a draft waits and nothing is sent ----
  await page.evaluate(() => fetch('/api/inbox', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sender: '同事', text: '周五前能把报价单发我吗？' }) }));
  await page.evaluate(() => (location.hash = '#/today'));
  await page.waitForSelector('.today-detail');
  const run = page.locator('.today-detail button.primary').first();
  if (await run.count()) {
    await run.click();
    await page.waitForSelector('.today-detail .summary, .today-detail .card', { timeout: 20000 });
    await page.waitForTimeout(800);
    const state = await page.evaluate(() => fetch('/api/outbox?status=pending').then((r) => r.json()));
    const sent = await page.evaluate(() => fetch('/api/outbox?status=sent').then((r) => r.json()));
    check('a workflow run writes a draft that waits for a yes', (state.items ?? []).length >= 1, `${(state.items ?? []).length} draft(s) waiting`);
    check('a workflow run sends nothing by itself', (sent.items ?? []).length === 0);
    await shot('07-today-run');
  } else check('daily digest can be started from the page', false, 'no run button');

  // ---- connect page: the directory of agent products ----
  await page.evaluate(() => (location.hash = '#/connect'));
  await page.waitForSelector('#catalog-list article');
  const allCards = await page.locator('#catalog-list article').count();
  check('the directory lists every product', allCards === 149, `${allCards} cards`);
  await page.locator('#catalog-search').fill('agent zero');
  await page.waitForFunction(() => document.querySelectorAll('#catalog-list article').length < 10);
  check('the directory can be searched', (await page.locator('#catalog-list article[data-entry="agent-zero"]').count()) === 1);
  await page.locator('#catalog-search').fill('');
  await page.locator('[data-filter="none"]').click();
  const noneCards = await page.locator('#catalog-list article').count();
  check('products that cannot be connected are listed with a reason', noneCards > 0 && noneCards < 60, `${noneCards} cards`);
  await page.locator('#catalog-list article button').first().click();
  check('the reason is shown in plain words', (await page.locator('dialog .notice, .dialog .notice').count()) >= 1);
  await shot('07b-directory');
  await page.keyboard.press('Escape');
  // ---- connect a product so it can read memory ----
  await page.locator('[data-filter="memory"]').click();
  await page.locator('#catalog-search').fill('agent zero');
  await page.locator('#catalog-list article[data-entry="agent-zero"] button').click();
  await page.locator('dialog [data-act="memory"]').click();
  await page.waitForSelector('#pass-token pre');
  const tok = await page.locator('#pass-token pre').innerText();
  check('connecting a product issues a pass token and shows ready settings', /^hn_/.test(tok) && (await page.locator('dialog pre.code').count()) >= 3);
  await shot('07c-pass');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#links-list article');
  check('the connection shows under Connected', (await page.locator('#links-list article').count()) === 1);
  // ---- add an agent that speaks the OpenAI format as a partner ----
  const openAi = await standIn(mocks.openAiAgent);
  const openEntry = async (id, name, filter) => {
    await page.locator('[data-tab="directory"]').click();
    await page.locator(`[data-filter="${filter}"]`).click();
    await page.locator('#catalog-search').fill(name);
    await page.locator(`#catalog-list article[data-entry="${id}"] button`).click();
  };
  const fillPartner = async (kind, values) => {
    await page.locator(`dialog [data-act="${kind}"]`).click();
    await page.waitForSelector('dialog [data-act="save-partner"]');
    for (const [k, v] of Object.entries(values)) await page.locator(`dialog [data-field="${k}"]`).last().fill(v);
    await page.locator('dialog [data-act="save-partner"]').click();
    await page.waitForSelector('#partner-result .notice');
    const ok = (await page.locator('#partner-result .notice.ok').count()) === 1;
    const text = await page.locator('#partner-result .notice').innerText();
    await page.locator('dialog [data-act="close-partner"]').last().click();
    await page.waitForSelector('#links-list article');
    return { ok, text };
  };
  await openEntry('hermes-agent', 'hermes agent', 'openai');
  await page.locator('dialog [data-act="openai"]').click();
  const preset = await page.locator('dialog [data-field="baseUrl"]').last().inputValue();
  await page.locator('dialog [data-act="close-partner"]').last().click();
  check('a product with a known local address has it filled in already', /^http:\/\/(127\.0\.0\.1|localhost):\d+/.test(preset), preset);
  const viaOpenAi = await fillPartner('openai', { baseUrl: openAi.origin });
  check('an OpenAI-format agent can be added as a partner and answers the test', viaOpenAi.ok && viaOpenAi.text.includes('ready'), viaOpenAi.text);
  check('the new partner shows under Connected', (await page.locator('#links-list article').count()) === 2);
  await shot('07d-partner');
  // ---- add an agent by the A2A protocol ----
  const a2aMock = await standIn(mocks.a2aAgent);
  await openEntry('agent-zero', 'agent zero', 'a2a');
  const viaA2a = await fillPartner('a2a', { url: a2aMock.origin });
  check('an A2A agent can be added as a partner and its task is followed to the answer', viaA2a.ok && viaA2a.text.includes('ready over A2A'), viaA2a.text);
  // ---- let another product start this app as an ACP agent, and a front end reach it over AG-UI ----
  await openEntry('deskfolk', 'deskfolk', 'acp');
  await page.locator('dialog [data-act="acp"]').click();
  await page.waitForSelector('#acp-launch pre');
  const launch = JSON.parse(await page.locator('#acp-launch pre').innerText());
  check('the ACP route issues a pass and shows a start command with an absolute path', /^hn_/.test(launch.env.HOMENODE_PASS_TOKEN) && path.isAbsolute(launch.args[0]) && fs.existsSync(launch.args[0]), launch.args[0]);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#links-list article');
  await openEntry('openbot-copilotkit', 'openbot', 'agui');
  await page.locator('dialog [data-act="agui"]').click();
  await page.waitForSelector('#agui-url pre');
  const aguiUrl = await page.locator('#agui-url pre').innerText();
  const aguiToken = await page.locator('#pass-token pre').innerText();
  const aguiRun = await fetch(aguiUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${aguiToken}` }, body: JSON.stringify({ threadId: 't', runId: 'r', messages: [{ id: '1', role: 'user', content: 'hello' }] }) });
  const aguiText = await aguiRun.text();
  check('the AG-UI address answers a run with the shown token', aguiRun.status === 200 && aguiText.includes('RUN_FINISHED') && aguiText.includes('TEXT_MESSAGE_CONTENT'));
  await page.keyboard.press('Escape');
  await page.waitForSelector('#links-list article');
  // ---- add a command-line agent as a partner ----
  const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hn-cli-'));
  stops.push(async () => fs.rmSync(cliDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cliDir, 'agent.mjs'), "console.log('ready from the command line: ' + process.argv.slice(2).length + ' args')");
  await openEntry('nanobot', 'nanobot', 'command');
  await page.locator('dialog [data-act="command"]').click();
  const presetCmd = await page.locator('dialog [data-field="argv"]').last().inputValue();
  await page.locator('dialog [data-act="close-partner"]').last().click();
  check('a product with a known command has it filled in already', presetCmd.split('\n')[0] === 'nanobot' && presetCmd.includes('{prompt}'), presetCmd.replace(/\n/g, ' '));
  const viaCli = await fillPartner('command', { argv: [process.execPath, path.join(cliDir, 'agent.mjs'), '-m', '{prompt}'].join('\n') });
  check('a command-line agent can be added as a partner and answers the test', viaCli.ok && viaCli.text.includes('ready from the command line: 2 args'), viaCli.text);
  // ---- add an agent with its own HTTP interface as a partner ----
  const httpMock = await standIn(mocks.httpAgent);
  await openEntry('go-bot', 'go bot', 'http');
  const viaHttp = await fillPartner('http', { url: `${httpMock.origin}/chat` });
  check('an agent with its own HTTP interface can be added as a partner and answers the test', viaHttp.ok && viaHttp.text.includes('ready over HTTP (string)'), viaHttp.text);
  // ---- webhooks: to another product (after a yes) and from it (into the inbox) ----
  const hookMock = await standIn(() => mocks.mock((req, res) => mocks.json(res, 200, { ok: true })));
  await openEntry('gumloop', 'gumloop', 'webhook');
  await page.locator('dialog [data-act="hook-out"]').click();
  await page.locator('dialog [data-field="hook-url"]').fill(`${hookMock.origin}/in`);
  await page.locator('dialog [data-field="hook-secret"]').fill('ui-secret');
  await page.locator('dialog [data-act="save-hook"]').click();
  await page.waitForSelector('#hook-result .notice');
  const hookSaved = await page.locator('#hook-result .notice').getAttribute('class');
  check('an outgoing webhook can be added and its test message arrives with the secret', hookSaved.includes('ok') && hookMock.requests.length === 1 && hookMock.requests[0].headers.authorization === 'Bearer ui-secret' && hookMock.requests[0].body.test === true);
  await page.locator('dialog [data-act="close-hook"]').click();
  await page.waitForSelector('#links-list [data-act="compose-hook"]');
  await page.locator('#links-list [data-act="compose-hook"]').first().click();
  await page.locator('dialog [data-field="hook-text"]').fill('Hello from the window');
  const hookBefore = hookMock.requests.length;
  await page.locator('dialog [data-act="send-hook"]').click();
  await page.waitForFunction(() => !document.querySelector('dialog [data-act="send-hook"]'));
  check('a message written for the webhook goes out when Send is pressed', hookMock.requests.length === hookBefore + 1 && hookMock.requests.at(-1).body.text === 'Hello from the window');
  await openEntry('gumloop', 'gumloop', 'webhook');
  await page.locator('dialog [data-act="hook-in"]').click();
  await page.waitForSelector('#hook-in-secret pre');
  const hookInUrl = await page.locator('#hook-in-url pre').innerText();
  const hookInSecret = await page.locator('#hook-in-secret pre').innerText();
  const hookNo = await fetch(hookInUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"no secret"}' });
  const hookYes = await fetch(hookInUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${hookInSecret}` }, body: '{"text":"Flow 3 finished"}' });
  await page.keyboard.press('Escape');
  await page.evaluate(() => (location.hash = '#/inbox'));
  await page.waitForFunction(() => document.body.innerText.includes('Flow 3 finished'));
  check('an incoming webhook needs its secret and files what arrives in the inbox', hookNo.status === 401 && hookYes.status === 202 && !(await page.locator('body').innerText()).includes('no secret'));
  await shot('07f-webhook-inbox');
  await page.evaluate(() => (location.hash = '#/connect'));
  await page.waitForSelector('#links-list article');
  // ---- another product's own tools, started as a command on this computer ----
  const stdioFixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'stdio-tool.mjs');
  await openEntry('mausbot', 'mausbot', 'source');
  await page.locator('dialog [data-act="source"]').click();
  await page.locator('dialog [data-field="src-command"]').fill([process.execPath, stdioFixture].join('\n'));
  await page.locator('dialog [data-act="save-source"]').click();
  await page.waitForSelector('dialog [data-field="src-tool"]');
  const srcTools = await page.locator('dialog [data-field="src-tool"] option').allInnerTexts();
  const srcPicked = await page.locator('dialog [data-field="src-tool"]').inputValue();
  check('a command on this computer can be added as an outside tool and its tools are listed', srcTools.length === 2 && srcPicked === 'list_notes' && srcTools[1].includes('('), srcTools.join(' | '));
  await page.locator('dialog [data-field="src-args"]').fill('{"topic":"window"}');
  await page.locator('dialog [data-act="use-source"]').click();
  await page.waitForSelector('#src-result .notice');
  const srcRead = await page.locator('#src-result').innerText();
  check('the picked tool is read once with the fixed arguments', (await page.locator('#src-result .notice.ok').count()) === 1 && srcRead.includes('Note about window'), srcRead.split('\n').slice(0, 2).join(' / '));
  await shot('07g-source');
  await page.locator('dialog [data-act="close-source"]').click();
  await page.waitForSelector('#links-list article');
  // ---- a product whose tools want a sign-in on its own website ----
  const appOrigin = new URL(page.url()).origin;
  const gate = await mocks.oauthGate({ origin: appOrigin, token: tok });
  await page.evaluate(() => { window.open = (u) => { window.__opened = String(u); return null; }; });
  await openEntry('notis', 'Notis', 'source');
  await page.locator('dialog [data-act="source"]').click();
  const authPicked = await page.locator('dialog [data-field="src-auth"]').inputValue();
  const tokenHidden = await page.locator('dialog [data-field="src-token"]').isHidden();
  await page.locator('dialog [data-field="src-url"]').fill(`${gate.origin}/mcp`);
  await page.locator('dialog [data-act="save-source"]').click();
  await page.locator('dialog [data-act="signin-source"]').click();
  await page.waitForFunction(() => !!window.__opened);
  const signInUrl = await page.evaluate(() => window.__opened);
  check('a product that wants a website sign-in opens its own sign-in page, and no token is asked for', authPicked === 'oauth' && tokenHidden && signInUrl.startsWith(`${gate.origin}/authorize?`), signInUrl.split('?')[0]);
  await shot('07i-signin');
  // The test plays the browser: the product's site sends it back to this computer with a one-time code.
  const sentBack = (await fetch(signInUrl, { redirect: 'manual' })).headers.get('location');
  const landed = await fetch(sentBack);
  await page.waitForSelector('dialog [data-field="src-tool"]', { timeout: 20000 });
  const gatedTools = await page.locator('dialog [data-field="src-tool"] option').count();
  check('after the sign-in comes back, its tools are listed', landed.status === 200 && sentBack.startsWith(`${appOrigin}/oauth/callback?`) && gatedTools === 3, `${gatedTools} tools`);
  await page.locator('dialog [data-act="close-source"]').click();
  await page.waitForSelector('#links-list article');
  await gate.close();
  // ---- a product reached by email: only the address is saved; checking sends nothing ----
  await openEntry('cue', 'Cue', 'email');
  await page.locator('dialog [data-act="email"]').click();
  await page.locator('dialog [data-field="mail-address"]').fill('agent@cue.example');
  const linksBeforeMail = await page.evaluate(() => document.querySelectorAll('#links-list article').length);
  await page.locator('dialog [data-act="save-email"]').click();
  await page.waitForSelector('#links-list [data-act="compose-mail"]');
  check('an email address can be saved as a connection, with a button to write to it', (await page.locator('#links-list [data-act="compose-mail"]').count()) === 1);
  const mailCard = page.locator('#links-list article', { has: page.locator('[data-act="compose-mail"]') });
  await mailCard.locator('[data-act="test-link"]').click();
  await page.waitForSelector('#links-list [data-check]');
  const mailCheck = await page.locator('#links-list article', { has: page.locator('[data-act="compose-mail"]') }).locator('[data-check]').innerText();
  check('checking that connection says the mailbox is not set up yet, on its card', (await page.locator('#links-list [data-check="bad"]').count()) === 1 && mailCheck.length > 10, mailCheck);
  // ---- check every connection at once, after one confirmation ----
  await page.locator('#check-all').click();
  await page.waitForSelector('dialog button.primary');
  const checkAllBody = await page.locator('dialog').last().innerText();
  await page.locator('dialog button.primary').last().click();
  const linkCount = await page.locator('#links-list article').count();
  await page.waitForFunction((n) => document.querySelectorAll('#links-list [data-check]').length === n, linkCount, { timeout: 60000 });
  const okCount = await page.locator('#links-list [data-check="ok"]').count();
  check('"check them all" asks first, then shows a result on every card', checkAllBody.length > 30 && okCount >= 3 && okCount < linkCount, `${okCount} ok of ${linkCount}`);
  await shot('07h-check-all');
  // ---- a product whose way of connecting is written as data: the form arrives filled in, only the owner's own values are missing ----
  const job = await standIn(mocks.jobAgent);
  await openEntry('gumloop', 'gumloop', 'http');
  await page.locator('dialog [data-act="http"]').click();
  await page.waitForSelector('dialog [data-act="save-partner"]');
  const recipeUrl = await page.locator('dialog [data-field="url"]').last().inputValue();
  const recipeStatus = await page.locator('dialog [data-field="statusUrl"]').last().inputValue();
  const saysDocs = await page.locator('dialog [data-recipe="docs"]').count();
  check('a product with ready-made settings opens with the form filled in, and says they come from its documentation', recipeUrl.includes('/agents/{AGENT_ID}/sessions') && recipeStatus.includes('{id}') && saysDocs === 1 && (await page.locator('dialog [data-field="param-AGENT_ID"]').count()) === 1, recipeUrl);
  // Without the agent id the settings are not accepted.
  await page.locator('dialog [data-field="url"]').last().fill(`${job.origin}/api/v1/agents/{AGENT_ID}/sessions`);
  await page.locator('dialog [data-field="key"]').last().fill('job-key');
  await page.locator('dialog [data-act="save-partner"]').click();
  await page.waitForSelector('.toast');
  check('settings with a blank still open are not saved', job.requests.length === 0 && (await page.locator('#partner-result .notice').count()) === 0);
  // The refusal just now is the expected answer, not a fault of the page.
  for (let i = problems.length - 1; i >= 0; i--) if (problems[i].includes('status of 400')) problems.splice(i, 1);
  await page.locator('dialog [data-field="param-AGENT_ID"]').fill('a1');
  await page.locator('dialog [data-act="save-partner"]').click();
  await page.waitForSelector('#partner-result .notice');
  const jobText = await page.locator('#partner-result .notice').innerText();
  check('the job it starts is followed to its end and the last answer is read', (await page.locator('#partner-result .notice.ok').count()) === 1 && jobText.includes('ready after a job'), jobText);
  await page.locator('dialog [data-act="close-partner"]').last().click();
  await page.waitForSelector('#links-list article');
  await shot('07i-recipe');
  // ---- paste an address: the app says which protocol answers there ----
  const linksBeforeDetect = await page.locator('#links-list article').count();
  await page.locator('#detect-input').fill(openAi.origin);
  await page.locator('#detect-go').click();
  await page.waitForSelector('#detect-result [data-hit]');
  const firstHit = await page.locator('#detect-result [data-hit]').first().evaluate((el) => `${el.dataset.hit}/${el.dataset.confidence}`);
  const lastHit = await page.locator('#detect-result [data-hit]').last().evaluate((el) => `${el.dataset.hit}/${el.dataset.confidence}`);
  check('a pasted address is recognised by the protocol that answers there, with the plain HTTP form as a fallback', firstHit === 'openai/sure' && lastHit === 'http/fallback', `${firstHit}, ${lastHit}`);
  await page.locator('#detect-name').fill('Found agent');
  await page.locator('#detect-result [data-hit="openai"] [data-act="detect-use"]').click();
  await page.waitForSelector('dialog [data-act="save-partner"]');
  const foundUrl = await page.locator('dialog [data-field="baseUrl"]').last().inputValue();
  await page.locator('dialog [data-act="save-partner"]').click();
  await page.waitForSelector('#partner-result .notice');
  check('what was found goes straight into the form and connects', foundUrl.startsWith(openAi.origin) && (await page.locator('#partner-result .notice.ok').count()) === 1, foundUrl);
  await page.locator('dialog [data-act="close-partner"]').last().click();
  await page.waitForFunction((n) => document.querySelectorAll('#links-list article').length === n + 1, linksBeforeDetect);
  await page.locator('#detect-input').fill('a2a-agent@example.com');
  await page.locator('#detect-go').click();
  await page.waitForSelector('#detect-result [data-hit="email"]');
  await page.locator('#detect-input').fill('npx -y some-mcp-server --stdio');
  await page.locator('#detect-go').click();
  await page.waitForSelector('#detect-result [data-hit="source"]');
  check('an email address and a command are recognised too, and the command is not run', (await page.locator('#detect-result [data-hit="command"]').count()) === 1);
  await shot('07j-detect');
  // ---- hand-off: a product with no interface at all can still be used, carried by hand ----
  await openEntry('rome', 'rome', 'none');
  const romeDialog = await page.locator('dialog').last().innerText();
  await page.locator('dialog [data-act="manual"]').click();
  await page.waitForSelector('dialog [data-act="save-partner"]');
  await page.locator('dialog [data-field="where"]').last().fill('its phone app');
  await page.locator('dialog [data-act="save-partner"]').click();
  await page.waitForSelector('#partner-result .notice.ok');
  await page.locator('dialog [data-act="close-partner"]').last().click();
  await page.waitForSelector('#links-list article');
  await page.locator('[data-tab="directory"]').click();
  const summaryAfter = await page.locator('#catalog-summary').innerText();
  check('a product with no interface says why and still offers the hand-off, which does not count as a connection route', romeDialog.length > 60 && summaryAfter.includes('128') && summaryAfter.includes('21'), summaryAfter);
  await page.evaluate(() => (location.hash = '#/chat'));
  await page.waitForSelector('.chat-input');
  const romeId = await page.locator('.composer select option', { hasText: 'Rome' }).getAttribute('value');
  await page.locator('.composer select').selectOption(romeId);
  await page.locator('.conv.new').click();
  await page.locator('.chat-input').fill('What should I ask the plumber on Friday?');
  await page.locator('.chat-input').press('Enter');
  await page.waitForSelector('[data-handoff]');
  const handText = await page.locator('[data-handoff] [data-field="handoff-text"]').innerText();
  check('a message to that product becomes a text to carry over, and nothing is sent', handText.includes('What should I ask the plumber on Friday?'), `${handText.length} characters`);
  // Leaving and coming back keeps the hand-off waiting.
  await page.evaluate(() => (location.hash = '#/memories'));
  await page.waitForFunction(() => !document.querySelector('.chat-input'));
  await page.evaluate(() => (location.hash = '#/chat'));
  await page.waitForSelector('[data-handoff]');
  await page.locator('[data-handoff] [data-field="handoff-reply"]').fill('Ask about the shut-off valve.');
  await page.locator('[data-handoff] [data-act="handoff-save"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-handoff]') && [...document.querySelectorAll('.msg.assistant .msg-body')].some((el) => el.textContent.includes('shut-off valve')));
  check('the answer pasted back becomes that product’s turn in the conversation', true);
  await shot('07k-handoff');
  await page.evaluate(() => (location.hash = '#/connect/mine'));
  await page.waitForSelector('#links-list article');
  //CONNECT-MORE

  // ---- language switch ----
  await page.evaluate(() => (location.hash = '#/settings'));
  await page.waitForSelector('#main h1');
  const zhNav = await page.locator('.nav-item').first().innerText();
  await page.evaluate(() => fetch('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ locale: 'en' }) }));
  await page.reload();
  await page.waitForSelector('nav.nav');
  const enNav = await page.locator('.nav-item').first().innerText();
  check('the interface switches between Chinese and English', zhNav !== enNav, `${zhNav.trim()} / ${enNav.trim()}`);
  await shot('08-english');

  // ---- the window is locked down ----
  const hasNode = await page.evaluate(() => typeof window.require !== 'undefined' || typeof window.process !== 'undefined');
  check('pages in the window cannot reach Node', !hasNode);

  check('no script errors on any page', problems.length === 0, problems.slice(0, 5).join(' | '));
} catch (e) {
  check('UI run finished', false, e.message.split('\n')[0]);
  if (problems.length) results.push('problems: ' + problems.slice(0, 8).join(' | '));
} finally {
  await app.close().catch(() => undefined);
  for (const stop of stops) await stop().catch(() => undefined);
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(results.join('\n'));
console.log(failed ? `\n${failed} check(s) failed` : `\nall ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
