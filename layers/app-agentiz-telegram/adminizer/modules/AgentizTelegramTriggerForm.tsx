import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";

/**
 * The config editor of `agentiz.telegram.trigger`.
 *
 * Three things a JSON schema cannot offer: the project picked from a list, the chats **already
 * linked** to that project as checkboxes, and "подключить новый чат" — which issues a one-time code,
 * shows what to send where, and watches the project's chats until the bot reports the code
 * confirmed. The bot learns *which* chat from the chat the code arrives in; the form only waits.
 *
 * Everything stays writable by hand (and over MCP): an empty chat list means "every chat of the
 * project", so a chat linked later starts feeding this node without the graph being edited.
 */

const PREFIX = (window as any).routePrefix ?? "/dashboard";
const TELEGRAM_URL = `${PREFIX}/agentiz-telegram`;
const PROJECTS_URL = `${PREFIX}/agentiz-repos`;
const DEFAULT_WINDOW = 5;
const POLL_MS = 3000;

interface NodeFormProps {
  config: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  readOnly?: boolean;
}

interface ProjectRow { id: string; name: string }
interface ChatRow { chatId: string; projectId: string; title: string | null; chatType: string | null; isActive: boolean }
interface LinkCode { code: string; command: string; groupLink: string | null; expiresAt: string }

const FIELD = "flex flex-col gap-1 text-sm";
const LABEL = "text-xs font-medium text-muted-foreground";
const CONTROL = "w-full rounded border px-2 py-1 text-sm";
const NOTE = "text-xs text-muted-foreground";

function chatIdsOf(value: unknown): string[] {
  return String(value ?? "").split(/[,\n]/).map((item) => item.trim()).filter(Boolean);
}

const AgentizTelegramTriggerForm: React.FC<NodeFormProps> = ({ config, onChange, readOnly }) => {
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [chats, setChats] = useState<ChatRow[]>([]);
  const [bot, setBot] = useState<{ configured: boolean; username: string | null } | null>(null);
  const [linkCode, setLinkCode] = useState<LinkCode | null>(null);
  const [confirmed, setConfirmed] = useState<ChatRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const knownChats = useRef<Set<string>>(new Set());

  const projectId = String(config.projectId ?? "");
  const selected = chatIdsOf(config.chatIds);
  const set = (patch: Record<string, unknown>) => onChange({ ...config, ...patch });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [projectsRes, statusRes] = await Promise.all([
          axios.get(PROJECTS_URL, { params: { _method: "getProjects" } }),
          axios.get(TELEGRAM_URL, { params: { _method: "getStatus" } }),
        ]);
        if (cancelled) return;
        setProjects(projectsRes.data?.data ?? []);
        setBot(statusRes.data?.data ?? null);
      } catch (e: any) {
        if (!cancelled) setError(e?.response?.data?.message ?? "Не удалось загрузить проекты и состояние бота");
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const loadChats = useCallback(async (): Promise<ChatRow[]> => {
    if (!projectId) return [];
    const res = await axios.get(TELEGRAM_URL, { params: { _method: "getChats", projectId } });
    const rows: ChatRow[] = res.data?.data ?? [];
    setChats(rows);
    return rows;
  }, [projectId]);

  useEffect(() => {
    setLinkCode(null);
    setConfirmed(null);
    setChats([]);
    if (!projectId) return;
    loadChats()
      .then((rows) => { knownChats.current = new Set(rows.map((row) => row.chatId)); })
      .catch((e: any) => setError(e?.response?.data?.message ?? "Не удалось загрузить чаты проекта"));
  }, [projectId, loadChats]);

  // While a code is out, watch for the chat it lands in. The bot confirms in the chat itself; this
  // only notices the new row and, if the node already names specific chats, adds it to them.
  useEffect(() => {
    if (!linkCode || confirmed) return undefined;
    const timer = setInterval(async () => {
      try {
        const rows = await loadChats();
        const fresh = rows.find((row) => !knownChats.current.has(row.chatId));
        if (!fresh) return;
        knownChats.current.add(fresh.chatId);
        setConfirmed(fresh);
        setLinkCode(null);
        if (selected.length > 0 && !selected.includes(fresh.chatId)) {
          set({ chatIds: [...selected, fresh.chatId].join(", ") });
        }
      } catch {
        // A missed poll is not worth a message; the next one retries.
      }
    }, POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkCode, confirmed, loadChats]);

  const requestCode = async () => {
    setError(null);
    setConfirmed(null);
    try {
      const res = await axios.post(TELEGRAM_URL, { projectId }, { params: { _method: "createLinkCode" } });
      setLinkCode(res.data?.data ?? null);
    } catch (e: any) {
      setError(e?.response?.data?.message ?? "Не удалось получить код");
    }
  };

  const toggleChat = (chatId: string, on: boolean) => {
    const next = on ? [...selected, chatId] : selected.filter((id) => id !== chatId);
    set({ chatIds: next.join(", ") });
  };

  const windowMinutes = config.windowMinutes === undefined || config.windowMinutes === "" ? "" : String(config.windowMinutes);

  return (
    <div className="flex flex-col gap-3">
      {error && (
        <div className="rounded border p-2 text-xs" style={{ borderColor: "#fecaca", backgroundColor: "#fef2f2", color: "#b91c1c" }}>
          {error}
        </div>
      )}
      {bot && !bot.configured && (
        <div className="rounded border p-2 text-xs" style={{ borderColor: "#fde68a", backgroundColor: "#fffbeb", color: "#92400e" }}>
          Токен бота не задан — сообщения не придут. agentiz.manageTelegram {"{"}action: "setToken"{"}"}.
        </div>
      )}

      <label className={FIELD}>
        <span className={LABEL}>Проект</span>
        <select
          className={CONTROL}
          disabled={readOnly}
          value={projectId}
          // Chats belong to a project; ids from the previous one would never match.
          onChange={(e) => set({ projectId: e.target.value, chatIds: "" })}
        >
          <option value="">любой проект</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>{project.name}</option>
          ))}
        </select>
      </label>

      {projectId && (
        <div className={FIELD}>
          <span className={LABEL}>Чаты</span>
          {chats.length === 0 && <span className={NOTE}>К проекту ещё не подключено ни одного чата.</span>}
          {chats.map((chat) => (
            <label key={chat.chatId} className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                disabled={readOnly}
                checked={selected.includes(chat.chatId)}
                onChange={(e) => toggleChat(chat.chatId, e.target.checked)}
              />
              <span>
                {chat.title ?? chat.chatId}
                <span className="block text-xs text-muted-foreground">
                  {chat.chatType ?? "чат"} · {chat.chatId}{chat.isActive ? "" : " · бот удалён из чата"}
                </span>
              </span>
            </label>
          ))}
          {chats.length > 0 && (
            <span className={NOTE}>Ничего не отмечено = все чаты проекта, включая подключённые позже.</span>
          )}

          {!readOnly && !linkCode && (
            <button type="button" className={CONTROL} onClick={requestCode} disabled={bot?.configured === false}>
              Подключить новый чат
            </button>
          )}

          {linkCode && (
            <div className="rounded border p-2 text-xs" style={{ borderColor: "#bfdbfe", backgroundColor: "#eff6ff", color: "#1e3a8a" }}>
              <div>Код: <b style={{ fontSize: 16, letterSpacing: 2 }}>{linkCode.code}</b> (действует 30 минут)</div>
              <ol style={{ paddingLeft: 16, marginTop: 6, listStyle: "decimal" }}>
                <li>Добавьте {bot?.username ? `@${bot.username}` : "бота"} в чат{linkCode.groupLink ? <> — или откройте <a href={linkCode.groupLink} target="_blank" rel="noreferrer" style={{ textDecoration: "underline" }}>эту ссылку</a> и выберите чат, тогда код отправится сам</> : null}.</li>
                <li>Отправьте в чат: <code>{linkCode.command}</code></li>
                <li>Бот ответит «Код подтверждён» — чат появится здесь.</li>
              </ol>
              <div style={{ marginTop: 6 }}>
                В группе у бота должен быть выключен privacy mode (@BotFather → /setprivacy → Disable), иначе он видит только команды.
                В канал бота добавляют администратором и публикуют команду постом.
              </div>
              <div style={{ marginTop: 6, opacity: 0.8 }}>Жду подтверждения…</div>
            </div>
          )}

          {confirmed && (
            <div className="rounded border p-2 text-xs" style={{ borderColor: "#bbf7d0", backgroundColor: "#f0fdf4", color: "#166534" }}>
              Код подтверждён: «{confirmed.title ?? confirmed.chatId}» подключён к проекту.
            </div>
          )}
        </div>
      )}

      <label className={FIELD}>
        <span className={LABEL}>Окно, минут</span>
        <input
          className={CONTROL}
          type="number"
          min={1}
          disabled={readOnly}
          placeholder={String(DEFAULT_WINDOW)}
          value={windowMinutes}
          onChange={(e) => set({ windowMinutes: e.target.value === "" ? undefined : Number(e.target.value) })}
        />
        <span className={NOTE}>
          Сколько собирать сообщения в одну пачку, считая от первого. Пусто = {DEFAULT_WINDOW}. Если чат слушают
          несколько узлов, действует самое короткое окно.
        </span>
      </label>
    </div>
  );
};

export default AgentizTelegramTriggerForm;
