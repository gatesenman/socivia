import path from 'node:path';
import { ensureDir, resolveDataDir } from './config.js';
import { getSetting, openDatabase, setSetting, type DB } from './db.js';
import { getOrCreateDbKey, openSecretStore, type SecretStore } from './secrets.js';
import { LocalHashEmbedder, type Embedder } from './vault/embed.js';
import { OllamaEmbedder } from './interop/adapters/vendors/ollama-embed.js';
import { Vault } from './vault/vault.js';
import { Importer } from './vault/importer.js';
import { Audit } from './auth/audit.js';
import { Passes } from './auth/passes.js';
import { Proposals } from './auth/proposals.js';
import { Authz } from './auth/authz.js';
import { ModelRouter } from './models/router.js';
import { Ledger } from './ledger/ledger.js';
import { Chat } from './chat/chat.js';
import type { CalendarSource, MailSender, MailSource } from './interop/model.js';
import { Mailbox } from './interop/adapters/email.js';
import { IcsCalendar } from './interop/adapters/calendar-ics.js';
import { McpSources, probeMcpSource, signInReturnMount } from './interop/adapters/mcp-sources.js';
import { Detector } from './interop/detect.js';
import { Inbox } from './workflows/inbox.js';
import { Outbox } from './workflows/outbox.js';
import { WorkflowEngine } from './workflows/engine.js';
import { TelegramChannel } from './interop/adapters/telegram.js';
import { Catalog } from './catalog/catalog.js';
import { Links } from './connect/links.js';
import { CustomPartners } from './interop/partners.js';
import { openAiCompatible } from './interop/adapters/openai-compatible.js';
import { a2a } from './interop/adapters/a2a.js';
import { command } from './interop/adapters/command.js';
import { httpAgent } from './interop/adapters/http.js';
import { manual } from './interop/adapters/manual.js';
import { AnthropicProvider } from './interop/adapters/vendors/anthropic.js';
import { OpenAIProvider } from './interop/adapters/vendors/openai.js';
import { GeminiProvider } from './interop/adapters/vendors/gemini.js';
import { OllamaProvider } from './interop/adapters/vendors/ollama.js';
import { AgentFace } from './agent/face.js';
import { Hooks, hookMount } from './interop/adapters/webhook.js';
import { mcpMount } from './interop/adapters/mcp-server.js';
import { aguiMount } from './interop/adapters/agui.js';
import type { Mount } from './interop/mount.js';

export interface EmbedderSetting {
  kind: 'local' | 'ollama';
  baseUrl?: string;
  model?: string;
  dim?: number;
}

export function embedderFromSetting(s: EmbedderSetting | null): Embedder {
  if (s?.kind === 'ollama' && s.baseUrl && s.model && s.dim) return new OllamaEmbedder(s.baseUrl, s.model, s.dim);
  return new LocalHashEmbedder();
}

export interface App {
  dataDir: string;
  db: DB;
  secrets: SecretStore;
  vault: Vault;
  importer: Importer;
  audit: Audit;
  passes: Passes;
  proposals: Proposals;
  authz: Authz;
  router: ModelRouter;
  ledger: Ledger;
  chat: Chat;
  mailbox: Mailbox;
  calendar: IcsCalendar;
  sources: McpSources;
  inbox: Inbox;
  outbox: Outbox;
  engine: WorkflowEngine;
  telegram: TelegramChannel;
  catalog: Catalog;
  links: Links;
  partners: CustomPartners;
  /** Looks at an address, an email address or a command the owner pasted and says which routes fit. */
  detector: Detector;
  face: AgentFace;
  hooks: Hooks;
  /** The doors of the local server that speak an outside protocol. */
  mounts: Mount[];
  /** Switches the semantic index to another embedder and re-indexes every memory. */
  setEmbedder(s: EmbedderSetting): Promise<{ indexed: number; id: string }>;
  close(): void;
}

export interface AppOptions {
  dataDir?: string;
  secrets?: SecretStore;
  /** Tests can stand in for the real mailbox and calendar. */
  mail?: MailSource & Partial<MailSender>;
  calendar?: CalendarSource;
}

/** Opens the vault and wires every part together. Starts nothing: no timers, no network. */
export async function createApp(opts: AppOptions = {}): Promise<App> {
  const dataDir = ensureDir(opts.dataDir ?? resolveDataDir());
  const secrets = opts.secrets ?? (await openSecretStore(dataDir));
  const db = openDatabase(path.join(dataDir, 'vault.db'), { keyHex: getOrCreateDbKey(secrets) });

  const vault = new Vault(db, embedderFromSetting(getSetting<EmbedderSetting | null>(db, 'embedder', null)));
  const audit = new Audit(db);
  const passes = new Passes(db, audit);
  const proposals = new Proposals(db, vault, audit);
  const authz = new Authz(vault, passes, proposals, audit);
  const router = new ModelRouter(db, secrets);
  // The built-in partners, in the order they are tried when the owner has picked no default.
  router.register(new AnthropicProvider(router.depsFor('anthropic')), { builtin: true });
  router.register(new OpenAIProvider(router.depsFor('openai')), { builtin: true });
  router.register(new GeminiProvider(router.depsFor('gemini')), { builtin: true });
  router.register(new OllamaProvider(router.depsFor('ollama')), { builtin: true });
  const ledger = new Ledger(db);
  const chat = new Chat(db, router, authz, passes, audit, ledger);
  const importer = new Importer(router, proposals, audit, ledger);
  const mailbox = new Mailbox(db, secrets);
  const calendar = new IcsCalendar(db, secrets);
  const sources = new McpSources(db, secrets, audit);
  const inbox = new Inbox(db);
  const sender: MailSender | null = opts.mail ? (opts.mail.send ? (opts.mail as MailSender) : null) : { configured: () => mailbox.canSend(), send: (m) => mailbox.send(m) };
  const outbox = new Outbox(db, audit, sender);
  const engine = new WorkflowEngine({ db, router, authz, passes, audit, ledger, inbox, outbox, mail: opts.mail ?? mailbox, calendar: opts.calendar ?? calendar, tools: sources });
  engine.ensureBuiltins();
  const telegram = new TelegramChannel({ db, secrets, chat, inbox, proposals, engine, router, audit });
  engine.onFinished = (wf, run) => telegram.notifyRun(wf, run);
  const catalog = new Catalog(undefined, path.join(dataDir, 'catalog.d'));
  const links = new Links(db);
  const partners = new CustomPartners(db, secrets, router, passes, audit);
  for (const adapter of [openAiCompatible, a2a, httpAgent, command, manual]) partners.register(adapter);
  partners.load();
  const detector = new Detector([(t) => a2a.probe!(t), probeMcpSource, (t) => openAiCompatible.probe!(t)]);
  const face = new AgentFace(router, authz, passes, audit, ledger);
  const hooks = new Hooks(db, secrets, audit, inbox);
  outbox.hooks = { name: (id) => { const h = hooks.get(id); return h?.direction === 'out' ? h.name : null; }, send: (id, m) => hooks.send(id, m) };

  const app: App = {
    dataDir, db, secrets, vault, importer, audit, passes, proposals, authz, router, ledger, chat, mailbox, calendar, sources, inbox, outbox, engine, telegram, catalog, links, partners, detector, face, hooks,
    mounts: [],
    async setEmbedder(s) {
      const embedder = s.kind === 'ollama' ? await OllamaEmbedder.probe(s.baseUrl ?? '', s.model ?? '') : new LocalHashEmbedder();
      const done = await vault.setEmbedder(embedder);
      setSetting(db, 'embedder', s.kind === 'ollama' ? { kind: 'ollama', baseUrl: s.baseUrl, model: s.model, dim: embedder.dim } : { kind: 'local' });
      audit.log({ actor: 'owner', action: 'settings.embedder', detail: { id: embedder.id } });
      return { indexed: done.indexed, id: embedder.id };
    },
    close() {
      engine.stop();
      telegram.stop();
      try {
        db.close();
      } catch {
        /* already closed */
      }
    },
  };
  app.mounts.push(mcpMount(app), aguiMount(app), hookMount(hooks), signInReturnMount(sources));
  return app;
}
