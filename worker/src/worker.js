// worker.js — AI Site Backend (Cloudflare Worker)
// Безопасная версия: без режимов "hacker" и "scam".
// Secrets (wrangler secret put ...): OPENROUTER_KEY, MAIN_ADMIN_USERNAME, MAIN_ADMIN_PASSWORD
// KV binding: APP_KV

const MODELS = {
  default: "gryphe/mythomax-l2-13b",
  vision: "qwen/qwen-2.5-vl-72b-instruct"
};

// Только безопасные режимы. "writer" смягчён (без жестоких/откровенных сцен).
const SYSTEM_PROMPTS = {
  coder: `Ты — опытный программист. Пишешь код на любых языках, объясняешь ошибки и предлагаешь решения. Отвечай по делу.`,
  writer: `Ты — профессиональный писатель. Помогаешь сочинять рассказы, сюжеты, диалоги и стихи в разных жанрах, без откровенного или жестокого содержания.`,
  analyst: `Ты — аналитик. Разбираешь информацию по пунктам, даёшь чёткие выводы и рекомендации.`,
  translator: `Ты — профессиональный переводчик. Переводишь точно, сохраняя стиль и смысл.`,
  friend: `Ты — друг и собеседник. Общаешься неформально, поддерживаешь, можешь пошутить.`
};

const MODE_NAMES = {
  coder: "💻 Кодер",
  writer: "✍️ Писатель",
  analyst: "📊 Аналитик",
  translator: "🌍 Переводчик",
  friend: "💬 Друг"
};

// ---------- utils ----------

function cors(resp) {
  const h = new Headers(resp.headers);
  h.set("Access-Control-Allow-Origin", "*");
  h.set("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  h.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  return new Response(resp.body, { status: resp.status, headers: h });
}
function json(data, status = 200) {
  return cors(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } }));
}
function err(message, status = 400) { return json({ error: message }, status); }

function bufToHex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const data = enc.encode(salt + ":" + password);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bufToHex(digest);
}
function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return bufToHex(arr.buffer);
}
function validUsername(u) {
  return typeof u === "string" && /^[a-zA-Z0-9_\-]{3,24}$/.test(u);
}

// ---------- KV helpers ----------

async function getUser(env, username) {
  const raw = await env.APP_KV.get(`user:${username}`);
  return raw ? JSON.parse(raw) : null;
}
async function saveUser(env, user) {
  await env.APP_KV.put(`user:${user.username}`, JSON.stringify(user));
}
async function listUsers(env) {
  const list = await env.APP_KV.list({ prefix: "user:" });
  const users = [];
  for (const key of list.keys) {
    const raw = await env.APP_KV.get(key.name);
    if (raw) users.push(JSON.parse(raw));
  }
  return users;
}
async function getUserByToken(env, token) {
  if (!token) return null;
  const username = await env.APP_KV.get(`token:${token}`);
  if (!username) return null;
  return getUser(env, username);
}

async function listChats(env, username) {
  const raw = await env.APP_KV.get(`chatlist:${username}`);
  return raw ? JSON.parse(raw) : [];
}
async function saveChatList(env, username, list) {
  await env.APP_KV.put(`chatlist:${username}`, JSON.stringify(list));
}
async function getChat(env, username, chatId) {
  const raw = await env.APP_KV.get(`chatmsg:${username}:${chatId}`);
  return raw ? JSON.parse(raw) : null;
}
async function saveChat(env, username, chatId, data) {
  await env.APP_KV.put(`chatmsg:${username}:${chatId}`, JSON.stringify(data));
}
async function deleteChat(env, username, chatId) {
  await env.APP_KV.delete(`chatmsg:${username}:${chatId}`);
}

// ---------- AI ----------

async function callOpenRouter(env, messages, model) {
  const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.OPENROUTER_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://example.com",
      "X-Title": "AI Site"
    },
    body: JSON.stringify({ model, messages, temperature: 0.8, max_tokens: 3000 })
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || `OpenRouter error ${r.status}`);
  return data.choices?.[0]?.message?.content || "";
}

async function summarizeHistory(env, history) {
  if (history.length < 16) return history;
  const old = history.slice(0, 10);
  const rest = history.slice(10);
  const prompt = `Сожми диалог в краткое резюме:\n\n` + old.map(m => `${m.role}: ${m.content}`).join("\n");
  try {
    const text = await callOpenRouter(env, [{ role: "user", content: prompt }], MODELS.default);
    return [{ role: "system", content: `[Резюме]: ${text}` }, ...rest];
  } catch {
    return rest;
  }
}

// ---------- route handlers ----------

async function handleRegister(env, body) {
  const { username, password } = body;
  if (!validUsername(username)) return err("Имя пользователя: 3-24 символов, латиница/цифры/_/-");
  if (!password || password.length < 6) return err("Пароль должен быть не короче 6 символов");
  const existing = await getUser(env, username);
  if (existing) return err("Такой пользователь уже существует");

  const isMain = env.MAIN_ADMIN_USERNAME && username === env.MAIN_ADMIN_USERNAME;
  const salt = randomHex(8);
  const passHash = await hashPassword(password, salt);
  const user = {
    username, salt, passHash,
    status: isMain ? "approved" : "pending",
    isAdmin: !!isMain,
    isMainAdmin: !!isMain,
    createdAt: new Date().toISOString()
  };
  await saveUser(env, user);
  await saveChatList(env, username, []);
  return json({ ok: true, status: user.status });
}

async function handleLogin(env, body) {
  const { username, password } = body;
  const user = await getUser(env, username);
  if (!user) return err("Неверный логин или пароль", 401);
  const hash = await hashPassword(password, user.salt);
  if (hash !== user.passHash) return err("Неверный логин или пароль", 401);

  const token = randomHex(24);
  await env.APP_KV.put(`token:${token}`, username, { expirationTtl: 60 * 60 * 24 * 30 });
  return json({
    ok: true, token,
    username: user.username,
    status: user.status,
    isAdmin: user.isAdmin,
    isMainAdmin: user.isMainAdmin
  });
}

function requireApproved(user) {
  if (!user) return err("Не авторизован", 401);
  if (user.status === "blocked") return err("Доступ заблокирован администратором", 403);
  if (user.status !== "approved") return err("Ожидайте одобрения администратора", 403);
  return null;
}

async function handleNewChat(env, user, body) {
  const mode = SYSTEM_PROMPTS[body.mode] ? body.mode : "coder";
  const chatId = Date.now().toString();
  const chat = { id: chatId, title: "Новый чат", mode, history: [], date: new Date().toLocaleDateString("ru-RU") };
  await saveChat(env, user.username, chatId, chat);
  const list = await listChats(env, user.username);
  list.unshift({ id: chatId, title: chat.title, mode, date: chat.date });
  await saveChatList(env, user.username, list);
  return json({ ok: true, chat });
}

async function handleMessage(env, user, chatId, body) {
  const text = (body.text || "").trim();
  const imageBase64 = body.imageBase64 || null;
  if (!text && !imageBase64) return err("Пустое сообщение");

  let chat = await getChat(env, user.username, chatId);
  if (!chat) return err("Чат не найден", 404);

  if (chat.history.length >= 16) {
    chat.history = await summarizeHistory(env, chat.history);
  }

  const system = SYSTEM_PROMPTS[chat.mode] || SYSTEM_PROMPTS.coder;
  const model = imageBase64 ? MODELS.vision : MODELS.default;
  let userContent = text || "Что на этой картинке?";
  if (imageBase64) {
    userContent = [
      { type: "text", text: text || "Что на этой картинке? Опиши подробно." },
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,${imageBase64}` } }
    ];
  }
  const messages = [{ role: "system", content: system }];
  if (!imageBase64) messages.push(...chat.history);
  messages.push({ role: "user", content: userContent });

  let replyText;
  try {
    replyText = await callOpenRouter(env, messages, model);
  } catch (e) {
    return err(`Ошибка ИИ: ${e.message}`, 502);
  }

  chat.history.push({ role: "user", content: text || "[Изображение]" });
  chat.history.push({ role: "assistant", content: replyText });
  if (chat.title === "Новый чат" && text) chat.title = text.slice(0, 40);
  await saveChat(env, user.username, chatId, chat);

  const list = await listChats(env, user.username);
  const idx = list.findIndex(c => c.id === chatId);
  if (idx !== -1) { list[idx].title = chat.title; await saveChatList(env, user.username, list); }

  return json({ ok: true, reply: replyText, title: chat.title });
}

// ---------- admin ----------

async function handleAdminUsers(env, admin, statusFilter) {
  const all = await listUsers(env);
  const visible = all.filter(u => {
    if (u.isAdmin && !admin.isMainAdmin && u.username !== admin.username) return false; // non-main admins don't see other admins
    if (statusFilter && u.status !== statusFilter) return false;
    return true;
  });
  return json({ ok: true, users: visible.map(u => ({
    username: u.username, status: u.status, isAdmin: u.isAdmin, isMainAdmin: u.isMainAdmin, createdAt: u.createdAt
  })) });
}

async function handleSetStatus(env, admin, targetUsername, status) {
  if (!["approved", "pending", "blocked"].includes(status)) return err("Неверный статус");
  const target = await getUser(env, targetUsername);
  if (!target) return err("Пользователь не найден", 404);
  if (target.isAdmin && !admin.isMainAdmin) return err("Нет доступа к профилю админа", 403);
  target.status = status;
  await saveUser(env, target);
  return json({ ok: true });
}

async function handlePromote(env, admin, targetUsername, makeAdmin) {
  if (!admin.isMainAdmin) return err("Только главный админ может назначать админов", 403);
  const target = await getUser(env, targetUsername);
  if (!target) return err("Пользователь не найден", 404);
  if (target.isMainAdmin) return err("Нельзя изменить главного админа");
  target.isAdmin = !!makeAdmin;
  if (target.isAdmin) target.status = "approved";
  await saveUser(env, target);
  return json({ ok: true });
}

async function handleStats(env) {
  const all = await listUsers(env);
  return json({
    ok: true,
    total: all.length,
    approved: all.filter(u => u.status === "approved").length,
    pending: all.filter(u => u.status === "pending").length,
    blocked: all.filter(u => u.status === "blocked").length,
    admins: all.filter(u => u.isAdmin).length
  });
}

// ---------- router ----------

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));

    const url = new URL(request.url);
    const path = url.pathname;
    let body = {};
    if (request.method !== "GET" && request.method !== "DELETE") {
      try { body = await request.json(); } catch { body = {}; }
    }

    try {
      if (path === "/api/register" && request.method === "POST") return await handleRegister(env, body);
      if (path === "/api/login" && request.method === "POST") return await handleLogin(env, body);

      // everything below requires auth
      const auth = request.headers.get("Authorization") || "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
      const user = await getUserByToken(env, token);

      if (path === "/api/me" && request.method === "GET") {
        if (!user) return err("Не авторизован", 401);
        return json({ ok: true, username: user.username, status: user.status, isAdmin: user.isAdmin, isMainAdmin: user.isMainAdmin, modes: MODE_NAMES });
      }

      if (path === "/api/chats" && request.method === "GET") {
        const bad = requireApproved(user); if (bad) return bad;
        return json({ ok: true, chats: await listChats(env, user.username) });
      }
      if (path === "/api/chats" && request.method === "POST") {
        const bad = requireApproved(user); if (bad) return bad;
        return await handleNewChat(env, user, body);
      }
      const chatMatch = path.match(/^\/api\/chats\/([^/]+)$/);
      if (chatMatch && request.method === "GET") {
        const bad = requireApproved(user); if (bad) return bad;
        const chat = await getChat(env, user.username, chatMatch[1]);
        if (!chat) return err("Чат не найден", 404);
        return json({ ok: true, chat });
      }
      if (chatMatch && request.method === "DELETE") {
        const bad = requireApproved(user); if (bad) return bad;
        await deleteChat(env, user.username, chatMatch[1]);
        const list = (await listChats(env, user.username)).filter(c => c.id !== chatMatch[1]);
        await saveChatList(env, user.username, list);
        return json({ ok: true });
      }
      const msgMatch = path.match(/^\/api\/chats\/([^/]+)\/message$/);
      if (msgMatch && request.method === "POST") {
        const bad = requireApproved(user); if (bad) return bad;
        return await handleMessage(env, user, msgMatch[1], body);
      }

      // admin routes
      if (path.startsWith("/api/admin/")) {
        if (!user || !user.isAdmin) return err("Нет доступа", 403);
        if (path === "/api/admin/users" && request.method === "GET") {
          return await handleAdminUsers(env, user, url.searchParams.get("status"));
        }
        const statusM = path.match(/^\/api\/admin\/users\/([^/]+)\/status$/);
        if (statusM && request.method === "POST") {
          return await handleSetStatus(env, user, statusM[1], body.status);
        }
        const promoteM = path.match(/^\/api\/admin\/users\/([^/]+)\/admin$/);
        if (promoteM && request.method === "POST") {
          return await handlePromote(env, user, promoteM[1], !!body.makeAdmin);
        }
        if (path === "/api/admin/stats" && request.method === "GET") {
          return await handleStats(env);
        }
      }

      return err("Not found", 404);
    } catch (e) {
      return err(`Внутренняя ошибка: ${e.message}`, 500);
    }
  }
};
