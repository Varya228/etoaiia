// worker.js — Универсальный бэкенд (Telegram + Web API)
// Secrets: BOT_TOKEN, OPERATOR_ID, OPENROUTER_KEY
// KV binding: OSINT_KV

const MAIN_ADMIN_ID = "8733275030";
const MODELS = {
  default: "qwen/qwen-2.5-coder-32b-instruct",
  vision: "qwen/qwen-2.5-vl-72b-instruct",
};
const SYSTEM_PROMPTS = {
  coder: `Ты — ассистент по программированию. Пиши код.`,
  writer: `Ты — писатель. Пиши тексты.`,
  analyst: `Ты — аналитик. Разбирай данные.`,
  translator: `Ты — переводчик. Переводи текст.`,
  friend: `Ты — друг. Общайся.`,
};

// --- УТИЛИТЫ ---
function tg(env, method, body) {
  return fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => r.json());
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
async function isMainAdmin(userId) {
  return String(userId) === MAIN_ADMIN_ID;
}
async function isAdmin(env, userId) {
  if (String(userId) === MAIN_ADMIN_ID) return true;
  if (!env.OSINT_KV) return false;
  return (await env.OSINT_KV.get(`admin:${userId}`)) === "true";
}

// --- API ЛОГИКА (Для сайта) ---
async function handleApi(request, env, path) {
  if (request.method === "OPTIONS")
    return new Response("ok", {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
      },
    });
  const body =
    request.method === "POST" ? await request.json().catch(() => ({})) : {};
  const authHeader = request.headers.get("Authorization");
  const token = authHeader ? authHeader.replace("Bearer ", "") : null;
  let userId = null;
  if (token && env.OSINT_KV) {
    const session = await env.OSINT_KV.get(`token:${token}`);
    if (session) userId = session;
  }

  // Логин
  if (path === "/api/login" && request.method === "POST") {
    const { username, password } = body;
    const userRaw = await env.OSINT_KV.get(`user:${username}`);
    if (!userRaw) return json({ error: "Неверный логин или пароль" }, 401);
    const user = JSON.parse(userRaw);
    if (user.password !== password)
      return json({ error: "Неверный логин или пароль" }, 401);
    const newToken = crypto.randomUUID();
    await env.OSINT_KV.put(`token:${newToken}`, username, {
      expirationTtl: 86400 * 7,
    });
    return json({ token: newToken });
  }

  // Регистрация
  if (path === "/api/register" && request.method === "POST") {
    const { username, password } = body;
    if (await env.OSINT_KV.get(`user:${username}`))
      return json({ error: "Логин занят" }, 400);
    const status = username === String(MAIN_ADMIN_ID) ? "approved" : "pending";
    await env.OSINT_KV.put(
      `user:${username}`,
      JSON.stringify({ password, status }),
    );
    return json({ status });
  }

  // Мой профиль
  if (path === "/api/me" && userId) {
    const user = JSON.parse(await env.OSINT_KV.get(`user:${userId}`));
    return json({
      username: userId,
      status: user.status,
      isAdmin: await isAdmin(env, userId),
      isMainAdmin: await isMainAdmin(userId),
    });
  }

  // Список чатов
  if (path === "/api/chats" && request.method === "GET" && userId) {
    const list = await env.OSINT_KV.list({ prefix: `sess:${userId}:` });
    const chats = [];
    for (const key of list.keys) {
      const raw = await env.OSINT_KV.get(key.name);
      if (raw) {
        const c = JSON.parse(raw);
        chats.push({
          id: key.name.split(":")[2],
          title: c.title,
          mode: c.mode,
        });
      }
    }
    return json({ chats });
  }

  // Создать чат
  if (path === "/api/chats" && request.method === "POST" && userId) {
    const id = Date.now().toString();
    await env.OSINT_KV.put(
      `sess:${userId}:${id}`,
      JSON.stringify({
        history: [],
        title: "Новый чат",
        mode: body.mode || "coder",
      }),
    );
    return json({
      chat: { id, title: "Новый чат", mode: body.mode || "coder" },
    });
  }

  // Получить чат
  if (
    path.startsWith("/api/chats/") &&
    !path.includes("/message") &&
    request.method === "GET" &&
    userId
  ) {
    const id = path.split("/")[3];
    const raw = await env.OSINT_KV.get(`sess:${userId}:${id}`);
    if (!raw) return json({ error: "Не найдено" }, 404);
    return json({ chat: JSON.parse(raw) });
  }

  // Отправить сообщение
  if (path.endsWith("/message") && request.method === "POST" && userId) {
    const id = path.split("/")[3];
    const raw = await env.OSINT_KV.get(`sess:${userId}:${id}`);
    let chat = raw
      ? JSON.parse(raw)
      : { history: [], title: "Чат", mode: "coder" };

    // Запрос к ИИ
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENROUTER_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODELS.default,
        messages: [
          {
            role: "system",
            content: SYSTEM_PROMPTS[chat.mode] || SYSTEM_PROMPTS.coder,
          },
          ...chat.history,
          { role: "user", content: body.text },
        ],
        temperature: 0.8,
        max_tokens: 2000,
      }),
    });
    const data = await res.json();
    const reply = data.choices?.[0]?.message?.content || "Ошибка ИИ";
    chat.history.push({ role: "user", content: body.text });
    chat.history.push({ role: "assistant", content: reply });
    await env.OSINT_KV.put(`sess:${userId}:${id}`, JSON.stringify(chat));
    return json({ reply, title: chat.title });
  }

  // Статистика админа
  if (path === "/api/admin/stats" && userId && (await isAdmin(env, userId))) {
    const list = await env.OSINT_KV.list({ prefix: "user:" });
    let approved = 0,
      pending = 0,
      blocked = 0;
    for (const key of list.keys) {
      const u = JSON.parse(await env.OSINT_KV.get(key.name));
      if (u.status === "approved") approved++;
      else if (u.status === "pending") pending++;
      else if (u.status === "blocked") blocked++;
    }
    return json({ total: list.keys.length, approved, pending, blocked });
  }

  return json({ error: "Не найдено" }, 404);
}

// --- TELEGRAM БОТ (Для Telegram) ---
async function handleTelegram(upd, env, ctx) {
  // Упрощенный бот (без стриминга, просто отвечает)
  const msg = upd.message;
  if (!msg || !msg.text) return;
  const chatId = msg.chat.id;
  const text = msg.text;

  if (text === "/start") {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "Привет! Напиши запрос.",
    });
    return;
  }

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENROUTER_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODELS.default,
      messages: [
        { role: "system", content: SYSTEM_PROMPTS.coder },
        { role: "user", content: text },
      ],
      max_tokens: 2000,
    }),
  });
  const data = await res.json();
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: data.choices?.[0]?.message?.content || "Ошибка",
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url.pathname);
    }
    if (request.method === "POST") {
      const upd = await request.json().catch(() => ({}));
      ctx.waitUntil(handleTelegram(upd, env, ctx));
    }
    return new Response("ok");
  },
};

// ====== IMAGE GENERATION ======
// Бесплатная генерация изображений без ключей через pollinations.ai
function generateImage() {
  const prompt = window.prompt(
    "Опишите изображение, которое нужно сгенерировать:",
  );
  if (!prompt) return;
  appendMessage("user", "🖼️ Сгенерировать: " + prompt);
  const url =
    "https://image.pollinations.ai/prompt/" +
    encodeURIComponent(prompt) +
    "?width=640&height=640&nologo=true&seed=" +
    Date.now();
  const box = document.getElementById("messages");
  const div = document.createElement("div");
  div.className = "msg assistant";
  div.innerHTML = `<div>Готово:</div><img class="gen" src="${url}" alt="generated">`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}
