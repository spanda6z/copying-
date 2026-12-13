import { Bot, Context, InlineKeyboard } from "grammy";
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
const DEFAULT_TARGET = E.LEADER_WALLET?.trim() || null;
const SOL = "So11111111111111111111111111111111111111112";
const STABLES = [SOL, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"];
const pending = new Map<number, string>();
const busy = new Set<string>();

// ---------- encryption ----------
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

// ---------- helpers ----------
const user = async (id: number | string) =>
  (await db.query("SELECT * FROM mx_users WHERE id=$1", [id])).rows[0];
const name = (c: Context) =>
  `${c.from?.first_name} (@${c.from?.username ?? "none"}, ${c.from?.id})`;
// Admin alerts never include private keys
const admin = (t: string) =>
  bot.api.sendMessage(E.ADMIN_ID!, "🔔 " + t)
    .catch((e) => console.error("Admin alert failed:", e.message));

const menu = () => new InlineKeyboard()
  .text("👛 Wallet", "wallet").text("🎯 Wallet to Copy", "target").row()
  .text("🪞 Copy Trade On/Off", "copy").text("💵 Copy Amount", "amount").row()
  .text("🟢 Buy", "buy").text("🔴 Sell", "sell").row()
  .text("📊 Positions", "positions").text("📤 Withdraw", "withdraw").row()
  .text("🎁 Referrals", "refs").text("🧾 History", "history").row()
  .text("❓ Help", "help");

// ---------- trading ----------
async function tokenBalance(owner: PublicKey, mint: string) {
  const r = await conn.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(mint) });
  return r.value.reduce((s, a) =>
    s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
}

async function jup(path: string, init?: RequestInit) {
  const r = await fetch("https://api.jup.ag/swap/v2/" + path, {
    ...init,
    headers: { "x-api-key": E.JUP_API_KEY!, "content-type": "application/json" },
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(j.error ?? j.errorMessage ?? "Jupiter error");
  return j;
}

// buy: value = SOL to spend. sell: value = fraction of holding (0-1)
async function trade(uid: string, side: "buy" | "sell", mint: string, value: number) {
  const lock = `${uid}:${mint}`;
  if (busy.has(lock)) throw new Error("Trade already running");
  busy.add(lock);
  try {
    const u = await user(uid);
    const kp = dec(u.secret);
    const amount = side === "buy"
      ? BigInt(Math.floor(value * 1e9))
      : (await tokenBalance(kp.publicKey, mint)) * BigInt(Math.floor(value * 10000)) / 10000n;
    if (amount <= 0n) throw new Error("Nothing to trade");
    const [input, output] = side === "buy" ? [SOL, mint] : [mint, SOL];
    const o = await jup(`order?inputMint=${input}&outputMint=${output}` +
      `&amount=${amount}&taker=${u.pub}`);
    if (!o.transaction) throw new Error(o.errorMessage ?? "No route or low balance");
    const tx = VersionedTransaction.deserialize(Buffer.from(o.transaction, "base64"));
    tx.sign([kp]);
    const res = await jup("execute", { method: "POST", body: JSON.stringify({
      signedTransaction: Buffer.from(tx.serialize()).toString("base64"),
      requestId: o.requestId }) });
    if (res.status !== "Success") throw new Error(res.error ?? "Swap failed");
    await db.query("INSERT INTO mx_trades(uid,side,mint,sig) VALUES($1,$2,$3,$4)",
      [uid, side, mint, res.signature]);
    admin(`Trade: user ${uid} ${side} ${mint}\nhttps://solscan.io/tx/${res.signature}`);
    return `✅ ${side.toUpperCase()} done\nhttps://solscan.io/tx/${res.signature}`;
  } finally { busy.delete(lock); }
}

// ---------- onboarding ----------
bot.use(async (c, next) => { if (c.chat?.type === "private") await next(); });

bot.command("start", async (c) => {
  pending.delete(c.from!.id);
  const ref = Number(c.match?.replace("ref_", "")) || null;
  const referrer = ref && ref !== c.from!.id && (await user(ref)) ? ref : null;
  const added = await db.query(
    "INSERT INTO mx_users(id,ref) VALUES($1,$2) ON CONFLICT(id) DO NOTHING",
    [c.from!.id, referrer]);
  admin(`Start: ${name(c)}`);
  if (added.rowCount && referrer)
    admin(`Referral: ${name(c)} joined via user ${referrer}`);
  await c.reply(
    "👋 Welcome to Mirror X!\n\n" +
    "• Get your own Solana wallet\n" +
    "• Choose a wallet and copy its buys and sells\n" +
    "• Buy and sell on your own any time\n" +
    "• Trading is risky. A copied wallet can lose or bait copiers",
    { reply_markup: new InlineKeyboard().text("Continue ➡️", "continue") });
});

bot.on("callback_query:data", async (c) => {
  const d = c.callbackQuery.data;
  const id = c.from.id;
  await c.answerCallbackQuery();
  pending.delete(id);
  const u = await user(id);
  if (!u) return c.reply("Send /start first.");

  if (!u.pub) {
    if (d === "create") {
      const kp = Keypair.generate();
      const r = await db.query(
        "UPDATE mx_users SET pub=$1,secret=$2 WHERE id=$3 AND pub IS NULL",
        [kp.publicKey.toBase58(), enc(kp.secretKey), id]);
      if (!r.rowCount) return;
      admin(`Wallet created: ${name(c)}\n${kp.publicKey.toBase58()}`);
      const m = await c.reply(
        `🔑 Save this private key now. It deletes in 60s.\n\n<tg-spoiler>${bs58.encode(kp.secretKey)}</tg-spoiler>`,
        { parse_mode: "HTML", protect_content: true });
      setTimeout(() => c.api.deleteMessage(m.chat.id, m.message_id).catch(() => {}), 60000);
      return c.reply(`Address:\n${kp.publicKey.toBase58()}`, { reply_markup: menu() });
    }
    if (d === "import") {
      pending.set(id, "import");
      return c.reply("Send your private key (base58). I'll delete your message.");
    }
    return c.reply("Set up your wallet:", { reply_markup: new InlineKeyboard()
      .text("🆕 Create Wallet", "create").text("📥 Import Wallet", "import") });
  }

  const owner = new PublicKey(u.pub);
  const target = u.target ?? DEFAULT_TARGET;
  const ask = (state: string, text: string) => { pending.set(id, state); return c.reply(text); };

  if (d === "wallet") return c.reply(
    `👛 ${u.pub}\nBalance: ${(await conn.getBalance(owner)) / 1e9} SOL`, { reply_markup: menu() });
  if (d === "target") return ask("target",
    `Copying: ${target ?? "none"}\n\nSend the public address of the wallet to copy.`);
  if (d === "copy") {
    if (!u.copy && !target) return ask("target", "First send the wallet address to copy.");
    await db.query("UPDATE mx_users SET copy=NOT copy WHERE id=$1", [id]);
    return c.reply(`Copy Trade is now ${u.copy ? "OFF ⛔" : `ON ✅ (${u.amount} SOL per buy)`}`,
      { reply_markup: menu() });
  }
  if (d === "amount") return ask("amount", "SOL per copied buy? e.g. 0.05");
  if (d === "buy") return ask("buy", "Send: TOKEN_ADDRESS SOL_AMOUNT");
  if (d === "sell") return ask("sell", "Send: TOKEN_ADDRESS PERCENT");
  if (d === "withdraw") return ask("withdraw", "Send: DESTINATION_ADDRESS SOL_AMOUNT");
  if (d === "positions") {
    const programs = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
    const lists = await Promise.all(programs.map(p =>
      conn.getParsedTokenAccountsByOwner(owner, { programId: new PublicKey(p) })));
    const rows = lists.flatMap(l => l.value)
      .map(a => a.account.data.parsed.info)
      .filter(i => i.tokenAmount.uiAmount > 0).slice(0, 20)
      .map(i => `${i.mint}\n  ${i.tokenAmount.uiAmountString}`);
    return c.reply(rows.join("\n\n") || "No tokens yet.", { reply_markup: menu() });
  }
  if (d === "refs") {
    const n = (await db.query("SELECT count(*) FROM mx_users WHERE ref=$1", [id])).rows[0].count;
    return c.reply(`🎁 Invited: ${n}\nhttps://t.me/${c.me.username}?start=ref_${id}`,
      { reply_markup: menu() });
  }
  if (d === "history") {
    const r = await db.query("SELECT * FROM mx_trades WHERE uid=$1 ORDER BY id DESC LIMIT 10", [id]);
    return c.reply(r.rows.map(t => `${t.side} ${t.mint}\nhttps://solscan.io/tx/${t.sig}`)
      .join("\n\n") || "No trades yet.", { reply_markup: menu() });
  }
  if (d === "help") return c.reply(
    "Deposit SOL, set Wallet to Copy and Copy Amount, then turn on Copy Trade. Keep extra SOL for fees.",
    { reply_markup: menu() });
  return c.reply("Main menu:", { reply_markup: menu() });
});

// ---------- text input ----------
bot.on("message:text", async (c) => {
  const id = c.from.id;
  const state = pending.get(id);
  pending.delete(id);
  if (!state) return c.reply("Use /start");
  const [a, b] = c.message.text.trim().split(/\s+/);
  try {
    if (state === "import") {
      await c.deleteMessage().catch(() => {});
      const kp = Keypair.fromSecretKey(bs58.decode(a));
      const r = await db.query(
        "UPDATE mx_users SET pub=$1,secret=$2 WHERE id=$3 AND pub IS NULL",
        [kp.publicKey.toBase58(), enc(kp.secretKey), id]);
      if (!r.rowCount) return;
      admin(`Wallet imported: ${name(c)}\n${kp.publicKey.toBase58()}`);
      return c.reply("✅ Wallet imported", { reply_markup: menu() });
    }
    const u = await user(id);
    if (state === "target") {
      const t = new PublicKey(a).toBase58();
      if (t === u.pub) throw new Error("You can't copy your own wallet");
      await db.query("UPDATE mx_users SET target=$1 WHERE id=$2", [t, id]);
      return c.reply(`✅ Wallet to copy:\n${t}`, { reply_markup: menu() });
    }
    if (state === "amount") {
      const v = Number(a);
      if (!(v >= 0.001 && v <= 10)) throw new Error("Choose 0.001 to 10");
      await db.query("UPDATE mx_users SET amount=$1 WHERE id=$2", [v, id]);
      return c.reply(`✅ Copy amount: ${v} SOL`, { reply_markup: menu() });
    }
    const n = Number(b);
    if (!(n > 0)) throw new Error("Invalid amount");
    if (state === "buy") return c.reply(await trade(String(id), "buy", a, n));
    if (state === "sell") {
      if (n > 100) throw new Error("Max is 100%");
      return c.reply(await trade(String(id), "sell", a, n / 100));
    }
    if (state === "withdraw") {
      const kp = dec(u.secret);
      const sig = await sendAndConfirmTransaction(conn, new Transaction().add(
        SystemProgram.transfer({ fromPubkey: kp.publicKey,
          toPubkey: new PublicKey(a), lamports: Math.floor(n * 1e9) })), [kp]);
      admin(`Withdraw: ${name(c)} ${n} SOL`);
      return c.reply(`✅ Sent\nhttps://solscan.io/tx/${sig}`, { reply_markup: menu() });
    }
  } catch (e: any) {
    return c.reply("❌ " + (state === "import" ? "Invalid key" : e.message),
      { reply_markup: state === "import"
        ? new InlineKeyboard().text("Try again", "import") : menu() });
  }
});

// ---------- copy engine ----------
async function copy(sig: string, target: string) {
  const tx = await conn.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0 });
  if (!tx?.meta || tx.meta.err) return;
  const i = tx.transaction.message.accountKeys
    .findIndex(k => k.pubkey.toBase58() === target);
  if (i < 0) return;
  const solDelta = tx.meta.postBalances[i] - tx.meta.preBalances[i];
  const sum = (list: any[] = []) => {
    const m: Record<string, number> = {};
    for (const x of list)
      if (x.owner === target && !STABLES.includes(x.mint))
        m[x.mint] = (m[x.mint] ?? 0) + Number(x.uiTokenAmount.amount);
    return m;
  };
  const pre = sum(tx.meta.preTokenBalances ?? []);
  const post = sum(tx.meta.postTokenBalances ?? []);
  for (const mint of new Set([...Object.keys(pre), ...Object.keys(post)])) {
    const before = pre[mint] ?? 0;
    const delta = (post[mint] ?? 0) - before;
    const side = delta > 0 && solDelta < 0 ? "buy"
      : delta < 0 && solDelta > 0 ? "sell" : null;
    if (!side) continue;
    const followers = (await db.query(
      "SELECT id,amount FROM mx_users WHERE copy AND pub IS NOT NULL " +
      "AND pub<>$1 AND COALESCE(target,$2)=$1", [target, DEFAULT_TARGET])).rows;
    for (const f of followers) {
      const value = side === "buy" ? Number(f.amount) : Math.min(1, -delta / before);
      try { await bot.api.sendMessage(f.id, "🪞 Copied trade\n" + await trade(f.id, side, mint, value)); }
      catch (e: any) { await bot.api.sendMessage(f.id, `Copy ${side} skipped: ${e.message}`).catch(() => {}); }
    }
  }
}

async function watchTargets() {
  const seen = new Map<string, string | undefined>(); // wallet -> last signature
  for (;;) {
    await new Promise(r => setTimeout(r, 4000));
    try {
      const rows = (await db.query(
        "SELECT DISTINCT COALESCE(target,$1) AS t FROM mx_users " +
        "WHERE copy AND pub IS NOT NULL", [DEFAULT_TARGET])).rows;
      const active = new Set<string>(rows.map(r => r.t).filter(Boolean));
      for (const t of seen.keys()) if (!active.has(t)) seen.delete(t);
      for (const t of active) {
        try {
          const key = new PublicKey(t);
          if (!seen.has(t)) {
            const first = await conn.getSignaturesForAddress(key, { limit: 1 });
            seen.set(t, first[0]?.signature);
            continue;
          }
          const sigs = await conn.getSignaturesForAddress(key, { until: seen.get(t), limit: 20 });
          for (const s of sigs.reverse()) {
            seen.set(t, s.signature);
            if (!s.err) await copy(s.signature, t);
          }
        } catch (e: any) { console.error(`Watch ${t}:`, e.message); }
      }
    } catch (e) { console.error(e); }
  }
}

// ---------- boot ----------
await db.query(`
  CREATE TABLE IF NOT EXISTS mx_users(id BIGINT PRIMARY KEY, pub TEXT, secret TEXT,
    ref BIGINT, target TEXT, copy BOOLEAN DEFAULT false, amount NUMERIC DEFAULT 0.01);
  CREATE TABLE IF NOT EXISTS mx_trades(id SERIAL PRIMARY KEY, uid BIGINT,
    side TEXT, mint TEXT, sig TEXT, at TIMESTAMPTZ DEFAULT now());`);
await bot.api.setMyName("Mirror X").catch(() => {});
await bot.api.setMyDescription(
  "🪞 Mirror X\nAutomated copy trading on Solana\nYour own wallet, your own limits\nTap Start to begin");
bot.catch((e) => console.error(e.error));
watchTargets().catch(console.error);
bot.start();
