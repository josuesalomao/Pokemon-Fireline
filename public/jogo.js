// Pokemon Fireline — cliente do jogo
// - EmulatorJS roda a ROM no canvas (arquivo local do jogador)
// - WebSocket troca posição, chat e batalhas com o servidor
// - Amigos no mesmo mapa são desenhados sobre o canvas, com nome e personagem
const $ = (id) => document.getElementById(id);
let me = null;
let players = [];
let wildPokemon = [];
let ws = null;
let currentBattle = null;

// Posição local: lida da RAM quando possível; sem ROM, setas do teclado (teste).
const myPos = { mapGroup: 3, mapNum: 0, x: 10, y: 10, dir: "down" };

async function loadMe() {
  const r = await fetch("/api/me");
  if (!r.ok) { location.href = "index.html"; return; }
  const j = await r.json();
  $("whoami").textContent = `${j.user.username} · ₽${j.user.money}`;
  if (j.user.role === "admin") $("adminLink").hidden = false;
}

$("logout").onclick = async (e) => {
  e.preventDefault();
  await fetch("/api/logout", { method: "POST" });
  location.href = "index.html";
};

// ---------- Emulador no canvas ----------
// Save inicial automático: o servidor troca o nome do personagem pelo nome
// de usuário do banco (e o rival vira Gary). Ao abrir o jogo, o save é
// injetado no emulador e o jogador já nasce no quarto, sem Prof. Carvalho.
window.EJS_onGameStart = async () => {
  try {
    if (localStorage.getItem("fireline-save-inicial") === "aplicado") return;
    const res = await fetch("/api/save-inicial");
    if (!res.ok) return; // admin ainda não configurou o save-modelo
    const save = new Uint8Array(await res.arrayBuffer());
    const gm = window.EJS_emulator.gameManager;
    const path = gm.getSaveFilePath();
    gm.FS.writeFile(path, save);
    gm.loadSaveFiles();
    localStorage.setItem("fireline-save-inicial", "aplicado");
    $("status").textContent = "Save inicial aplicado: bem-vindo ao quarto! Reinicie o jogo no menu do emulador se ele abrir no título.";
  } catch (err) {
    console.warn("Save inicial não aplicado:", err);
  }
};

$("romInput").addEventListener("change", () => {
  const file = $("romInput").files[0];
  if (!file) return;
  window.EJS_player = "#emulator";
  window.EJS_core = "gba";
  window.EJS_gameUrl = URL.createObjectURL(file);
  window.EJS_pathtodata = "https://cdn.emulatorjs.org/stable/data/";
  window.EJS_startOnLoaded = true;
  const script = document.createElement("script");
  script.src = "https://cdn.emulatorjs.org/stable/data/loader.js";
  document.body.appendChild(script);
  $("status").textContent = "Carregando emulador…";
});

// Leitura da posição na RAM do Fire Red.
// SaveBlock1: ponteiro em 0x03005008; offsets x=0, y=2, mapGroup=4, mapNum=5.
// O EmulatorJS não expõe a RAM por API pública; tentamos o acesso interno ao
// módulo WASM e, se não estiver disponível, mantemos a posição de teste.
function readRamPosition() {
  try {
    const emu = window.EJS_emulator;
    const heap = emu?.gameManager?.Module?.HEAPU8 || emu?.Module?.HEAPU8;
    if (!heap) return null;
    // TODO(fase 2): mapear endereços GBA (EWRAM/IWRAM) no heap do core mGBA
    // e ler gSaveBlock1 -> x/y/mapGroup/mapNum. Ver PLANO no README.
    return null;
  } catch { return null; }
}

setInterval(() => {
  const pos = readRamPosition();
  if (pos) Object.assign(myPos, pos);
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "pos", ...myPos }));
  drawOverlay();
}, 150);

// Movimento de teste com setas (enquanto a leitura da RAM não entra)
document.addEventListener("keydown", (e) => {
  const moves = { ArrowUp: [0, -1, "up"], ArrowDown: [0, 1, "down"], ArrowLeft: [-1, 0, "left"], ArrowRight: [1, 0, "right"] };
  const m = moves[e.key];
  if (!m || document.activeElement.tagName === "INPUT") return;
  myPos.x += m[0]; myPos.y += m[1]; myPos.dir = m[2];
  drawOverlay();
});

// ---------- Desenhar amigos sobre o canvas ----------
// Tela GBA: 240x160, tiles de 16px => 15x10 tiles; jogador local no centro.
function drawOverlay() {
  const overlay = $("overlay");
  overlay.innerHTML = "";
  for (const w of wildPokemon) {
    if (w.mapGroup !== myPos.mapGroup || w.mapNum !== myPos.mapNum) continue;
    const dx = w.x - myPos.x, dy = w.y - myPos.y;
    if (Math.abs(dx) > 7 || Math.abs(dy) > 5) continue;
    const el = document.createElement("div");
    el.className = "player-tag wild-tag";
    el.style.left = ((dx + 7.5) / 15) * 100 + "%";
    el.style.top = ((dy + 5) / 10) * 100 + "%";
    el.innerHTML = `<div class="name">⭐ ${escapeHtml(w.species)} Nv ${w.level}</div><div class="wild-sprite">🐾</div>`;
    el.title = "Clique pra tentar capturar";
    el.onclick = () => ws.send(JSON.stringify({ type: "catch", id: w.id }));
    overlay.appendChild(el);
  }
  if (!me) return;
  const stage = $("stage").getBoundingClientRect();
  const tileW = stage.width / 15;
  const tileH = stage.height / 10;
  for (const p of players) {
    if (p.id === me.id) continue;
    if (p.mapGroup !== myPos.mapGroup || p.mapNum !== myPos.mapNum) continue;
    const dx = p.x - myPos.x;
    const dy = p.y - myPos.y;
    if (Math.abs(dx) > 8 || Math.abs(dy) > 6) continue;
    const el = document.createElement("div");
    el.className = "player-tag";
    el.style.left = (stage.width / 2 + dx * tileW) + "px";
    el.style.top = (stage.height / 2 + dy * tileH + tileH) + "px";
    el.title = "Chamar " + p.name + " pra batalha";
    el.innerHTML = `<div class="name">${escapeHtml(p.name)}</div>
                    <div class="sprite ${p.gender === "menina" ? "menina" : "menino"}"></div>`;
    el.onclick = () => {
      if (confirm(`Chamar ${p.name} pra batalha?`))
        ws.send(JSON.stringify({ type: "battle_challenge", targetId: p.id }));
    };
    overlay.appendChild(el);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------- Chat ----------
function addChat(from, message) {
  const box = $("chatMessages");
  const p = document.createElement("p");
  p.innerHTML = `<strong>${escapeHtml(from)}:</strong> ${escapeHtml(message)}`;
  box.appendChild(p);
  box.scrollTop = box.scrollHeight;
}
$("chatForm").onsubmit = (e) => {
  e.preventDefault();
  const text = $("chatInput").value.trim();
  if (!text || !ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: "chat", message: text }));
  $("chatInput").value = "";
};

// ---------- Batalha ----------
const POKE_EMOJI = { Bulbasaur: "🌱", Charmander: "🦎", Squirtle: "🐢" };
function fighterHtml(p) {
  const pct = Math.max(0, Math.round((p.pokemon.hp / p.pokemon.max_hp) * 100));
  return `<div class="trainer sprite ${p.gender === "menina" ? "menina" : "menino"}"></div>
    <strong>${escapeHtml(p.name)}</strong>
    <div class="poke">${POKE_EMOJI[p.pokemon.species] || "⭐"}</div>
    <div>${escapeHtml(p.pokemon.nickname || p.pokemon.species)} · Nv ${p.pokemon.level}</div>
    <div class="hpbar"><div style="width:${pct}%"></div></div>
    <div>HP ${p.pokemon.hp}/${p.pokemon.max_hp}</div>`;
}
function renderBattle(battle, log) {
  currentBattle = battle;
  const mine = battle.players.find((p) => p.id === me.id);
  const foe = battle.players.find((p) => p.id !== me.id);
  $("fighterMe").innerHTML = fighterHtml(mine);
  $("fighterFoe").innerHTML = fighterHtml(foe);
  if (log) $("battleLog").textContent = log;
  const myTurn = battle.turn === me.id;
  document.querySelectorAll("[data-move]").forEach((b) => { b.disabled = !myTurn; });
  if (!myTurn) $("battleLog").textContent += " Aguardando o oponente…";
  $("battleModal").classList.add("open");
}
document.querySelectorAll("[data-move]").forEach((b) => {
  b.onclick = () => {
    if (!currentBattle) return;
    ws.send(JSON.stringify({ type: "battle_move", battleId: currentBattle.id, move: b.dataset.move }));
  };
});
$("battleClose").onclick = () => {
  $("battleModal").classList.remove("open");
  $("battleClose").hidden = true;
  currentBattle = null;
  loadMe();
};

// ---------- WebSocket ----------
function connect() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  // Front no Vercel + servidor no Render: WebSocket vai direto pro Render
  const wsHost = location.hostname.endsWith("vercel.app")
    ? "pokemon-fireline.onrender.com"
    : location.host;
  ws = new WebSocket(`${proto}//${wsHost}/ws`);
  ws.onopen = () => { $("status").textContent = "Conectado ao servidor ✔"; };
  ws.onclose = () => {
    $("status").textContent = "Desconectado. Tentando de novo…";
    setTimeout(connect, 3000);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "welcome") { me = msg.me; }
    if (msg.type === "players") { players = msg.players; drawOverlay(); }
  if (msg.type === "map_pokemon") { wildPokemon = msg.pokemon; drawOverlay(); }
    if (msg.type === "chat") addChat(msg.from, msg.message);
    if (msg.type === "battle_invite") {
      if (confirm(`${msg.fromName} te chamou pra batalha. Aceitar?`))
        ws.send(JSON.stringify({ type: "battle_accept", fromId: msg.fromId }));
      else
        ws.send(JSON.stringify({ type: "battle_decline", fromId: msg.fromId }));
    }
    if (msg.type === "battle_declined") addChat("Servidor", `${msg.fromName} recusou a batalha.`);
    if (msg.type === "battle_start") renderBattle(msg.battle, "A batalha começou!");
    if (msg.type === "battle_update") renderBattle(msg.battle, msg.log);
    if (msg.type === "battle_end") {
      renderBattle(msg.battle, msg.log);
      document.querySelectorAll("[data-move]").forEach((b) => { b.disabled = true; });
      $("battleClose").hidden = false;
    }
  };
}

loadMe().then(connect);

// ---------- Controles de toque (celular) ----------
// D-pad e A/B na tela: mandam o comando pro emulador (simulateInput) e,
// sem ROM carregada, movem a posição de teste pra ver os amigos.
const EJS_BUTTONS = { up: 4, down: 5, left: 6, right: 7, a: 0, b: 1 };
function pressButton(name, down) {
  try {
    window.EJS_emulator?.gameManager?.simulateInput(0, EJS_BUTTONS[name], down ? 1 : 0);
  } catch {}
  if (down && ["up", "down", "left", "right"].includes(name)) {
    const moves = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
    myPos.x += moves[name][0];
    myPos.y += moves[name][1];
    myPos.dir = name;
    drawOverlay();
  }
}
document.querySelectorAll("#touchControls button").forEach((btn) => {
  const name = btn.dataset.dir || btn.dataset.btn;
  const start = (e) => { e.preventDefault(); pressButton(name, true); };
  const end = (e) => { e.preventDefault(); pressButton(name, false); };
  btn.addEventListener("touchstart", start, { passive: false });
  btn.addEventListener("touchend", end, { passive: false });
  btn.addEventListener("touchcancel", end, { passive: false });
  btn.addEventListener("mousedown", start);
  btn.addEventListener("mouseup", end);
  btn.addEventListener("mouseleave", end);
});
