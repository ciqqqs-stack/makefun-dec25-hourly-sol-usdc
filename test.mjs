// Synthetic protocol tests for the channel-breakout bot: run main.ts as a
// subprocess over generated OHLC paths (broad advance, broad sell-off, chop)
// with a simplified fill model (orders fill at the next bar's open, 15bps
// combined fee/slippage, cash and 25% weight-cap checks, partial sells by
// quantity), and assert determinism, guardrails (>=8 trades in 72 bars,
// weight cap, drawdown), rally participation, and sell-off shelter.
import { spawn } from 'node:child_process';
import assert from 'node:assert';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const CAPITAL = 10_000_000_000n; // 10,000 USDC at 6dp
const SCALE = 6;

function makePaths(kind, bars = 72) {
  return SYMBOLS.map((symbol, si) => {
    let seed = 987654321 + si * 13579;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const drift = kind === 'up' ? 0.0045 + si * 0.0007
      : kind === 'down' ? -0.0045 - si * 0.0006
      : (si % 3 - 1) * 0.0011;
    const vol = 0.005 + (si % 4) * 0.0018;
    let price = 80 + si * 23;
    const ohlc = [];
    for (let i = 0; i < bars; i++) {
      const o = price;
      price *= Math.exp(drift + (rnd() - 0.5) * 2 * vol);
      const c = price;
      ohlc.push({
        o, c,
        h: Math.max(o, c) * 1.0012,
        l: Math.min(o, c) * 0.9988,
      });
    }
    return { symbol, ohlc };
  });
}

async function runBot(kind) {
  const paths = makePaths(kind);
  const bars = paths[0].ohlc.length;
  const child = spawn('node', ['main.ts'], { cwd: new URL('.', import.meta.url).pathname });
  let buf = '';
  const replies = [];
  child.stdout.on('data', (d) => { buf += d; });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  const waitReply = async (seq) => {
    for (let i = 0; i < 300; i++) {
      const found = buf.split('\n').filter(Boolean)
        .map((l) => JSON.parse(l)).find((r) => r.seq === seq);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no reply for seq ${seq}`);
  };

  send({
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '7',
    symbols: SYMBOLS.map((s) => ({ symbol: s, mint: 'x', price_scale: SCALE, qty_scale: SCALE })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: CAPITAL.toString() },
    bar_interval: '1h', first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  });

  let cash = Number(CAPITAL);
  const positions = new Map(); // symbol -> {qty (whole tokens), cost}
  let pending = [];
  let trades = 0;
  let peakEquity = Number(CAPITAL);
  let maxDrawdown = 0;
  let maxWeight = 0;
  const barAt = (symbol, i) => paths.find((p) => p.symbol === symbol).ohlc[i];
  const equityAt = (i) => cash
    + [...positions].reduce((a, [s, p]) => a + p.qty * barAt(s, i).c * 1e6, 0);

  for (let seq = 0; seq < bars; seq++) {
    const fills = [];
    for (const o of pending) {
      const px = barAt(o.symbol, seq).o;
      if (o.side === 'buy') {
        const notional = Number(o.notional_quote_units);
        const held = positions.get(o.symbol);
        const heldVal = held ? held.qty * px * 1e6 : 0;
        if (notional > cash || heldVal + notional > 0.2501 * equityAt(Math.max(0, seq - 1))) {
          fills.push({ ...o, status: 'rejected' });
        } else {
          cash -= notional;
          const qty = (notional * 0.9985) / (px * 1e6);
          positions.set(o.symbol, {
            qty: (held?.qty ?? 0) + qty,
            cost: (held?.cost ?? 0) + notional,
          });
          fills.push({ ...o, status: 'filled' });
          trades++;
        }
      } else {
        const held = positions.get(o.symbol);
        const sellQty = Math.min(Number(o.qty) / 1e6, held?.qty ?? 0);
        if (!held || sellQty <= 0) { fills.push({ ...o, status: 'rejected' }); continue; }
        cash += sellQty * px * 1e6 * 0.9985;
        const left = held.qty - sellQty;
        if (left * px * 1e6 < 1e6) positions.delete(o.symbol); // dust
        else positions.set(o.symbol, { qty: left, cost: held.cost * (left / held.qty) });
        fills.push({ ...o, status: 'filled' });
        trades++;
      }
    }
    pending = [];

    const equity = equityAt(seq);
    peakEquity = Math.max(peakEquity, equity);
    maxDrawdown = Math.max(maxDrawdown, 1 - equity / peakEquity);
    for (const [s, p] of positions) {
      maxWeight = Math.max(maxWeight, (p.qty * barAt(s, seq).c * 1e6) / equity);
    }

    const enc = (x) => Math.round(x * 10 ** SCALE).toString();
    send({
      type: 'batch', seq, t: (seq + 1) * 3600000,
      bars: paths.map((p) => {
        const b = p.ohlc[seq];
        return {
          symbol: p.symbol, t: (seq + 1) * 3600000,
          o: enc(b.o), h: enc(b.h), l: enc(b.l), c: enc(b.c), v: null,
          o_depth: ['9000000000000'], c_depth: ['9000000000000'],
        };
      }),
      fills: fills.map((f) => ({
        client_id: f.client_id, symbol: f.symbol, side: f.side, status: f.status,
        reason: f.status === 'filled' ? null : 'insufficient_cash',
        decided_bar: seq - 1, fill_bar: seq, price: '0', qty: '0',
        notional_quote_units: '0', fee_quote_units: '0',
      })),
      account: {
        cash_quote_units: Math.round(cash).toString(),
        positions: [...positions].map(([s, p]) => ({
          symbol: s,
          qty: Math.round(p.qty * 1e6).toString(),
          cost_quote_units: Math.round(p.cost).toString(),
        })),
        equity_quote_units: Math.round(equity).toString(),
      },
    });
    const reply = await waitReply(seq);
    replies.push(JSON.stringify(reply));
    pending = reply.orders;
  }
  send({
    type: 'done', seq: bars, reason: 'end_of_data',
    account: {
      cash_quote_units: Math.round(cash).toString(), positions: [],
      equity_quote_units: Math.round(equityAt(bars - 1)).toString(),
    },
  });
  child.stdin.end();
  await new Promise((r) => child.on('close', r));

  const bh = SYMBOLS.reduce(
    (a, s) => a + (barAt(s, bars - 1).c / barAt(s, 0).c - 1) / SYMBOLS.length, 0,
  );
  return {
    replies, trades, bh, maxDrawdown, maxWeight,
    ret: equityAt(bars - 1) / Number(CAPITAL) - 1,
  };
}

for (const kind of ['up', 'down', 'chop']) {
  const a = await runBot(kind);
  const b = await runBot(kind);
  assert.deepEqual(a.replies, b.replies, `${kind}: replies must be deterministic`);
  assert.ok(a.trades >= 8, `${kind}: only ${a.trades} trades (< 8 guardrail)`);
  assert.ok(a.maxWeight <= 0.26, `${kind}: max weight ${a.maxWeight} over cap`);
  assert.ok(a.maxDrawdown <= 0.25, `${kind}: drawdown ${a.maxDrawdown} over guardrail`);
  console.log(
    `${kind}: trades=${a.trades} return=${(a.ret * 100).toFixed(2)}% `
    + `buy&hold=${(a.bh * 100).toFixed(2)}% maxDD=${(a.maxDrawdown * 100).toFixed(2)}% `
    + `maxWeight=${(a.maxWeight * 100).toFixed(1)}% deterministic=ok`,
  );
  if (kind === 'up') assert.ok(a.ret > 0.04, 'up: breakout bot should ride a broad rally');
  if (kind === 'down') assert.ok(a.ret > a.bh + 0.05, 'down: bot should shelter in cash vs buy-and-hold');
}
console.log('all tests passed');
