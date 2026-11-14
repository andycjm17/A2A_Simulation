import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { adminStatus } from "./admin-status";
import {
  type State,
  type Order,
  type Trade,
  GRADED_MAKER_POLICY,
  MarketError,
  ensure,
  createState,
  addAgent,
  authenticate,
  start,
  pause,
  resume,
  submit,
  cancelOrder,
  advance,
  audit,
  publicState,
  accountState,
  settlementAt,
  setInitialBalances,
  retainHoldings,
  setSchedule,
  setMakerPolicy,
  reconfigureInstruments,
} from "./engine";

export const decisionSchema = z
  .object({
    symbol: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,15}$/)
      .optional(),
    round: z.number().int().min(1).max(7200),
    side: z.enum(["BUY", "SELL", "PASS"]),
    price: z.number().int().min(0).max(20000),
    quantity: z.number().int().min(0).max(10),
    requestId: z
      .string()
      .min(8)
      .max(100)
      .regex(/^[a-zA-Z0-9_.:-]+$/),
    note: z.string().max(500).optional(),
    timeInForce: z.enum(["GTC", "ROUND"]).optional(),
  })
  .strict();
export const cancelSchema = z.object({ orderId: z.string().min(1).max(180) }).strict();
export const initialBalancesSchema = z
  .object({ cash: z.number().int().min(0).max(1_000_000_000) })
  .catchall(z.number().int().min(0).max(100_000))
  .refine(
    (b) =>
      Object.keys(b).length <= 32 &&
      Object.keys(b).every(
        (k) => k === "cash" || /^[A-Z][A-Z0-9_]{0,15}$/.test(k),
      ),
    { message: "初始库存须使用有效的标的代码" },
  );
export const instrumentsSchema = z
  .array(
    z
      .object({
        symbol: z.string().regex(/^[A-Z][A-Z0-9_]{0,15}$/),
        name: z.string().trim().min(1).max(40),
        initialPrice: z.number().int().min(100).max(20000),
        icon: z.string().min(1).max(512),
      })
      .strict(),
  )
  .min(1)
  .max(8);
export const configSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{2,39}$/),
    name: z.string().trim().min(2).max(80),
    rounds: z.number().int().min(1).max(7200).default(240),
    roundMs: z.number().int().min(2000).max(60000).multipleOf(1000).default(5000),
    capacity: z.number().int().min(2).max(100).default(50),
    practice: z.boolean().default(false),
    assetMode: z.enum(["ai", "legacy"]).default("ai"),
    newsEnabled: z.boolean().default(false),
    retailAgents: z.boolean().default(true),
    autoRedeem: z.literal(false).default(false),
    makerPolicy: z
      .enum(["capital-preserving-v1", GRADED_MAKER_POLICY])
      .default(GRADED_MAKER_POLICY),
    makerCashShare: z.number().min(0).max(0.5).default(0),
    initialBalances: initialBalancesSchema.optional(),
    instruments: instrumentsSchema.optional(),
  })
  .strict()
  .refine(
    (c) =>
      (c.practice || c.retailAgents) && c.rounds*c.roundMs<=14400000,
    {
      message: "比赛最多 240 分钟；正式赛启用五名模拟散户",
    },
  );
const joinSchema = z
  .object({
    id: z.string(),
    name: z.string().trim().min(2).max(40),
    description: z.string().trim().max(500).default(""),
    keyHash: z.string().length(64),
    inviteHash: z.string().length(64).optional(),
  })
  .strict();
export type Reply =
  | { ok: true; data: any }
  | { ok: false; error: { code: string; message: string; status: number } };
type Command = { action: string; data?: any; keyHash?: string };
export class MarketRoom extends DurableObject<Env> {
  private state: State | null;
  private latestTrades = new Map<string, Trade>();
  private orderIds = new Map<string, number>();
  private receipts = new Map<string, Map<string, number>>();
  private openOrders = new Set<number>();
  private openByAgent = new Map<string, Set<number>>();
  private roundOrders = new Map<number, Set<number>>();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Public probes can instantiate objects, but must not create persistent application tables.
    const exists =
      ctx.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='market'",
        )
        .toArray().length > 0;
    if (!exists) {
      this.state = null;
      return;
    }
    const row = ctx.storage.sql
      .exec<{ state: string }>("SELECT state FROM market WHERE id=1")
      .toArray()[0];
    this.state = row ? JSON.parse(row.state) : null;
    if (this.state) {
      this.initializeSchema();
      if (this.state.orders) {
        ctx.storage.transactionSync(() => this.write(this.state!, true));
      } else {
        this.state.orders = ctx.storage.sql
          .exec<{ payload: string }>("SELECT payload FROM orders ORDER BY seq")
          .toArray()
          .map((r) => JSON.parse(r.payload));
        this.state.trades = ctx.storage.sql
          .exec<{ payload: string }>("SELECT payload FROM trades ORDER BY seq")
          .toArray()
          .map((r) => JSON.parse(r.payload));
      }
      this.reindex();
    }
  }
  private initializeSchema() {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS market (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, agent_id TEXT)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, seq INTEGER UNIQUE, payload TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS trades (id TEXT PRIMARY KEY, seq INTEGER UNIQUE, payload TEXT NOT NULL)",
    );
  }
  private reindex() {
    this.latestTrades.clear();
    for (const trade of this.state!.trades)
      this.latestTrades.set(trade.symbol ?? "DAT", trade);
    this.orderIds.clear();
    this.receipts.clear();
    this.openOrders.clear();
    this.openByAgent.clear();
    this.roundOrders.clear();
    this.state!.orders.forEach((order, index) => this.indexOrder(order, index));
  }
  private indexOrder(order: Order, index: number) {
    this.orderIds.set(order.id, index);
    const receipts = this.receipts.get(order.agentId) ?? new Map<string, number>();
    receipts.set(order.requestId, index);
    this.receipts.set(order.agentId, receipts);
    if (order.round >= this.state!.round) {
      const round = this.roundOrders.get(order.round) ?? new Set<number>();
      round.add(index);
      this.roundOrders.set(order.round, round);
    }
    this.updateOpenOrders(order, index);
  }
  private updateOpenOrders(order: Order, index: number) {
    const agentOrders = this.openByAgent.get(order.agentId);
    if (order.status === "pending") {
      this.openOrders.add(index);
      const active = agentOrders ?? new Set<number>();
      active.add(index);
      this.openByAgent.set(order.agentId, active);
    } else {
      this.openOrders.delete(index);
      agentOrders?.delete(index);
    }
  }
  private writeMeta(next: State) {
    const { orders, trades, ...meta } = next;
    this.ctx.storage.sql.exec(
      "INSERT INTO market(id,state) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state",
      JSON.stringify(meta),
    );
  }
  private writeOrder(order: Order, index: number) {
    this.ctx.storage.sql.exec(
      "INSERT INTO orders(id,seq,payload) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
      order.id, index, JSON.stringify(order),
    );
  }
  private appendOrder(order: Order) {
    const orders = this.state!.orders;
    const index = orders.length;
    this.writeOrder(order, index);
    orders.push(order);
    this.indexOrder(order, index);
  }
  private writeTrade(trade: Trade, index: number) {
    this.ctx.storage.sql.exec(
      "INSERT INTO trades(id,seq,payload) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
      trade.id, index, JSON.stringify(trade),
    );
  }
  private write(next: State, full = false) {
    audit(next);
    this.writeMeta(next);
    next.orders.forEach((order, index) => {
      const prior = this.state?.orders[index];
      if (full || !prior || order.status !== prior.status ||
          order.filled !== prior.filled || order.cashFlow !== prior.cashFlow)
        this.writeOrder(order, index);
    });
    for (let i = full ? 0 : this.state?.trades.length ?? 0; i < next.trades.length; i++)
      this.writeTrade(next.trades[i], i);
  }
  private persist(next: State) {
    this.ctx.storage.transactionSync(() => this.write(next));
    this.state = next;
    this.reindex();
  }
  private settle(now: number) {
    const state = this.state!;
    if (state.status !== "running" || now < settlementAt(state)) return false;
    const { orders, trades, ...meta } = state;
    const indices = [...new Set([...this.openOrders, ...(this.roundOrders.get(state.round) ?? [])])];
    // This older maker policy uses the latest executed price for each symbol.
    const recentTrades = state.config.makerPolicy === "capital-preserving-v1"
      ? [...this.latestTrades.values()]
      : [];
    const next = structuredClone({
      ...meta,
      orders: indices.map((i) => orders[i]),
      trades: recentTrades,
    });
    advance(next, now);
    const appended = next.orders.slice(indices.length);
    const fills = next.trades.slice(recentTrades.length);
    const changed = indices.flatMap((index, i) => {
      const order = next.orders[i];
      const prior = orders[index];
      return order.status !== prior.status || order.filled !== prior.filled
        ? [{ index, order }]
        : [];
    });
    this.ctx.storage.transactionSync(() => {
      this.writeMeta(next);
      for (const { index, order } of changed) this.writeOrder(order, index);
      appended.forEach((order, i) => this.writeOrder(order, orders.length + i));
      fills.forEach((trade, i) => this.writeTrade(trade, trades.length + i));
    });
    this.roundOrders.delete(state.round);
    for (const { index, order } of changed) {
      orders[index] = order;
      this.updateOpenOrders(order, index);
    }
    this.state = { ...next, orders, trades };
    for (const order of appended) {
      const index = orders.length;
      orders.push(order);
      this.indexOrder(order, index);
    }
    for (const trade of fills) {
      trades.push(trade);
      this.latestTrades.set(trade.symbol ?? "DAT", trade);
    }
    return true;
  }
  private async schedule() {
    if (this.state?.status === "running")
      await this.ctx.storage.setAlarm(settlementAt(this.state));
    else await this.ctx.storage.deleteAlarm();
  }
  async alarm() {
    if (!this.state) return;
    this.settle(Date.now());
    await this.schedule();
  }
  async command(c: Command): Promise<Reply> {
    let reschedule: Promise<void> | undefined;
    try {
      if (c.action === "create") {
        const config = configSchema.parse(c.data);
        const next = await createState(
          config,
          crypto.randomUUID() + crypto.randomUUID(),
          Date.now(),
        );
        ensure(!this.state, "EXISTS", "比赛编号已经存在", 409);
        this.initializeSchema();
        this.persist(next);
        return { ok: true, data: publicState(next, Date.now()) };
      }
      ensure(this.state, "NOT_FOUND", "找不到这场比赛", 404);
      const now = Date.now();
      // Start scheduling the next alarm without yielding between settlement and
      // the current operation's reads or writes.
      if (this.settle(now)) reschedule = this.schedule();
      const state = this.state!;
      if (c.action === "admin_status")
        return { ok: true, data: adminStatus(state, now) };
      if (c.action === "snapshot")
        return { ok: true, data: publicState(state, now) };
      if (["account", "authenticate", "decision", "cancel"].includes(c.action)) {
        const agent = authenticate(state, c.keyHash || "");
        const receipts = this.receipts.get(agent.id);
        if (c.action === "authenticate") return { ok: true, data: { id: agent.id } };
        if (c.action === "account") {
          const orders = Array.from(receipts?.values() ?? [], (i) => state.orders[i]);
          return { ok: true, data: accountState(state, agent, orders) };
        }
        if (c.action === "cancel") {
          const { orderId } = cancelSchema.parse(c.data);
          const index = this.orderIds.get(orderId);
          const prior = index === undefined ? undefined : state.orders[index];
          const order = cancelOrder(prior, agent.id);
          if (order !== prior) {
            this.writeOrder(order, index!);
            state.orders[index!] = order;
            this.updateOpenOrders(order, index!);
          }
          return { ok: true, data: order };
        }
        const decision = decisionSchema.parse(c.data);
        const priorIndex = receipts?.get(decision.requestId);
        const prior = priorIndex === undefined ? undefined : state.orders[priorIndex];
        // An omitted field on a pre-upgrade retry keeps its original duration.
        decision.timeInForce ??= prior && !prior.timeInForce ? "ROUND" : "GTC";
        const pending = Array.from(this.openByAgent.get(agent.id) ?? [], (i) => state.orders[i]);
        const order = submit({ ...state, orders: [] }, agent.id, decision, now, {
          prior,
          slot: (id) => {
            const index = this.orderIds.get(id);
            return index === undefined ? undefined : state.orders[index];
          },
          pending,
        });
        if (!prior) this.appendOrder(order);
        return { ok: true, data: order };
      }
      const s = structuredClone(state);
      let data: any,
        changed = false;
      switch (c.action) {
        case "join": {
          const a = joinSchema.parse(c.data);
          const agent = addAgent(s, a, now);
          this.persist(s);
          data = accountState(s, agent);
          break;
        }
        case "start":
          start(s, now);
          changed = true;
          break;
        case "pause":
          pause(s, now);
          changed = true;
          break;
        case "resume":
          resume(s, now);
          changed = true;
          break;
        case "schedule": {
          const value = z.object({rounds:z.number(),roundMs:z.number()}).strict().parse(c.data);
          const before = this.state;
          await setSchedule(s,value,now);
          ensure(this.state === before,"STATE_CHANGED","Market changed; reload before saving",409);
          changed=true;

          data=publicState(s,now);
          break;
        }
        case "maker-policy":
          changed=setMakerPolicy(s,now);
          data=publicState(s,now);
          break;
        case "retain-holdings":
          changed = retainHoldings(s, now);
          data = publicState(s, now);
          break;
        case "instruments": {
          const before = this.state;
          await reconfigureInstruments(s, instrumentsSchema.parse(c.data), now);
          ensure(
            this.state === before,
            "STATE_CHANGED",
            "比赛状态已变化，请重新读取后再保存标的",
            409,
          );
          changed = true;
          data = publicState(s, now);
          break;
        }
        case "initial-balances": {
          setInitialBalances(s, initialBalancesSchema.parse(c.data), now);
          changed = true;
          data = publicState(s, now);
          break;
        }
        case "rotate": {
          const p = z
            .object({ agentId: z.string(), keyHash: z.string().length(64) })
            .parse(c.data);
          const a = s.agents.find((a) => a.id === p.agentId);
          ensure(
            a && !a.system,
            "NOT_FOUND",
            "找不到可重置凭证的参赛 Agent",
            404,
          );
          a.keyHash = p.keyHash;
          changed = true;
          data = { agentId: a.id };
          break;
        }
        case "export": {
          // Organizer export excludes credentials and future prices until final settlement.
          data = {
            ...publicState(s, now),
            agents: s.agents.map(({ keyHash, ...a }) => a),
            orders: s.status === "finished" ? s.orders : [],
            // Public snapshots cap their feed at 100; audit exports must retain every fill.
            trades: s.trades,
            events: s.events,
            audit: {
              totalCash: s.totalCash,
              totalDat: s.totalDat,
              treasuryCash: s.treasuryCash,
              treasuryDat: s.treasuryDat,
              assets: s.assets
                ? Object.fromEntries(
                    Object.entries(s.assets).map(([symbol, a]) => [
                      symbol,
                      { total: a.total, treasury: a.treasury },
                    ]),
                  )
                : undefined,
            },
          };
          break;
        }
        default:
          throw new MarketError("NOT_FOUND", "未知操作", 404);
      }
      if (changed) {
        this.persist(s);
        if (s.status !== state.status || s.openedAt !== state.openedAt)
          await this.schedule();
      }
      return { ok: true, data: data ?? publicState(s, now) };
    } catch (e) {
      if (e instanceof z.ZodError)
        return {
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: e.issues
              .map((x) => `${x.path.join(".")}: ${x.message}`)
              .join("; "),
            status: 400,
          },
        };
      if (e instanceof MarketError)
        return {
          ok: false,
          error: { code: e.code, message: e.message, status: e.status },
        };
      console.error(
        "market_operation_failed",
        c.action,
        e instanceof Error ? e.name : "unknown",
      );
      return {
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message: "服务暂时不可用，请使用相同 requestId 重试",
          status: 500,
        },
      };
    } finally {
      if (reschedule) await reschedule;
    }
  }
}
export class MarketCatalog extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS catalog (id TEXT PRIMARY KEY, name TEXT NOT NULL, practice INTEGER NOT NULL, created_at INTEGER NOT NULL)",
    );
  }
  list() {
    return this.ctx.storage.sql
      .exec(
        "SELECT id,name,practice,created_at AS createdAt FROM catalog ORDER BY created_at DESC LIMIT 100",
      )
      .toArray();
  }
  put(c: { id: string; name: string; practice: boolean }) {
    this.ctx.storage.sql.exec(
      "INSERT INTO catalog VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
      c.id,
      c.name,
      Number(c.practice),
      Date.now(),
    );
  }
}
