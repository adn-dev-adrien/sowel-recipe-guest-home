import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCatalog,
  createRecipe,
  heatingRefusalOf,
  isHeatingOpen,
  isThermostat,
  parseCommand,
  temperatureBucketsOf,
  wishOf,
  type EquipmentDetails,
  type HeatingCommand,
  type HistoryHelper,
  type RecipeContext,
} from "./index.js";

// Spec 003 (sowel-plugin-guestflow) — guest heating. The slot « Chauffages confiés » is the action
// boundary: a heating command reaches only an entrusted « Thermostat voyageur », in the order of rule 3.

type Handler = (event: Record<string, unknown>) => void;

const BRIDGE = "eq-bridge";
const NOW = Date.parse("2026-12-05T10:30:00Z");
const ISO = (ms: number) => new Date(ms).toISOString();

const thermostat = (id: string, name: string, propertyId: number, preheated: boolean, extra: Partial<EquipmentDetails> = {}): EquipmentDetails => ({
  id,
  name,
  type: "sensor",
  zoneId: "gite",
  dataBindings: [
    { alias: "propertyId", value: propertyId },
    { alias: "guestMode", value: "", lastUpdated: ISO(NOW) },
    { alias: "guestSetpoint", value: null, lastUpdated: ISO(NOW) },
    { alias: "guestStay", value: "" },
    { alias: "preheated", category: "generic", value: preheated, lastUpdated: ISO(NOW) },
    { alias: "heating", value: false, lastUpdated: ISO(NOW) },
    { alias: "target", unit: "°C", value: 17, lastUpdated: ISO(NOW) },
    { alias: "cut", value: "", lastUpdated: ISO(NOW) },
    { alias: "ownerMode", value: "auto", lastUpdated: ISO(NOW) },
  ],
  orderBindings: [
    { alias: "guest_order", type: "text" },
    { alias: "thermostat_status", type: "text" },
  ],
  ...extra,
});

function makeCtx(opts: { history?: HistoryHelper; failOrders?: boolean } = {}) {
  const zones = new Map([
    ["root", { id: "root", name: "Maison", parentId: null }],
    ["gite", { id: "gite", name: "Gîte", parentId: "root" }],
  ]);
  const eqs: EquipmentDetails[] = [
    {
      id: BRIDGE,
      name: "Domotique GuestFlow",
      type: "sensor",
      zoneId: "root",
      dataBindings: [
        { alias: "home_selection", value: "[]" },
        { alias: "home_command", value: "" },
        { alias: "home_command_seq", value: 100 },
      ],
      orderBindings: ["home_catalog", "home_readings", "home_series", "home_result"].map((alias) => ({ alias, type: "text" })),
    },
    thermostat("eq-nord", "Thermostat voyageur Nord", 1, true),
    thermostat("eq-est", "Thermostat voyageur Est", 1, false),
    thermostat("eq-grenier", "Thermostat voyageur Grenier", 2, false),
    {
      id: "eq-temp",
      name: "Thermomètre Nord",
      type: "sensor",
      zoneId: "gite",
      dataBindings: [{ alias: "temperature", category: "temperature", unit: "°C", value: 20.1, lastUpdated: ISO(NOW - 30_000) }],
      orderBindings: [],
    },
    {
      id: "eq-cave",
      name: "Cave",
      type: "sensor",
      zoneId: "gite",
      dataBindings: [{ alias: "temperature", category: "temperature", unit: "°C", value: 12, lastUpdated: ISO(NOW) }],
      orderBindings: [],
    },
  ];
  const state = new Map<string, unknown>();
  const orders: { equipmentId: string; alias: string; value: unknown }[] = [];
  const handlers: { type: string; handler: Handler }[] = [];
  const logs: string[] = [];
  const ctx: RecipeContext = {
    log: (m) => void logs.push(m),
    state: { get: (k) => (state.has(k) ? state.get(k) : null), set: (k, v) => void state.set(k, structuredClone(v)) },
    eventBus: {
      onType: ((type: string, handler: Handler) => {
        const entry = { type, handler };
        handlers.push(entry);
        return () => handlers.splice(handlers.indexOf(entry), 1);
      }) as RecipeContext["eventBus"]["onType"],
    },
    equipmentManager: {
      getAll: () => eqs.map(({ id, name, type, zoneId }) => ({ id, name, type, zoneId })),
      getById: (id) => eqs.find((e) => e.id === id),
      getByIdWithDetails: (id) => eqs.find((e) => e.id === id),
    },
    zoneManager: { getById: (id) => zones.get(id) },
    dispatchOrder: async (equipmentId, alias, value) => {
      orders.push({ equipmentId, alias, value });
      if (opts.failOrders && equipmentId !== BRIDGE) return { success: false, error: "not_occupied" };
      return { success: true };
    },
    ...(opts.history ? { helpers: { history: opts.history } } : {}),
  };
  const bridge = eqs.find((e) => e.id === BRIDGE)!;
  const setBridge = (alias: string, value: unknown) => {
    bridge.dataBindings!.find((b) => b.alias === alias)!.value = value;
    for (const h of handlers.filter((x) => x.type === "equipment.data.changed")) {
      h.handler({ equipmentId: BRIDGE, alias, value });
    }
  };
  let seq = 100;
  const sendCommand = (cmd: Record<string, unknown>) => {
    setBridge("home_command", JSON.stringify(cmd));
    seq += 1;
    setBridge("home_command_seq", seq);
  };
  const toBridge = (alias: string) =>
    orders.filter((o) => o.equipmentId === BRIDGE && o.alias === alias).map((o) => JSON.parse(String(o.value)));
  const toHouse = () => orders.filter((o) => o.equipmentId !== BRIDGE);
  return { ctx, eqs, state, logs, setBridge, sendCommand, toBridge, toHouse };
}

const PARAMS = {
  zone: "root",
  bridge: BRIDGE,
  sensors: ["eq-temp"],
  heaters: ["eq-nord", "eq-est", "eq-grenier"],
};
const heat = (id: number, equipmentId = "eq-est", payload: unknown = { mode: "comfort", setpoint: 20 }, age = 5_000, propertyId = 1) => ({
  id,
  kind: "heating",
  propertyId,
  equipmentId,
  payload,
  issuedAt: ISO(Date.now() - age),
});
const flush = () => vi.advanceTimersByTimeAsync(0);
const results = (toBridge: (a: string) => unknown[]) => toBridge("home_result");

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("heating slot", () => {
  it("is a multi-select of sensor equipments, optional", () => {
    const slot = createRecipe().slots.find((s) => s.id === "heaters")!;
    expect(slot).toMatchObject({ type: "equipment", list: true, required: false });
    expect(slot.constraints).toMatchObject({ equipmentType: "sensor", crossZone: true });
  });

  it("validates only « Thermostat voyageur » devices", () => {
    const recipe = createRecipe();
    const { ctx } = makeCtx();
    expect(() => recipe.validate(PARAMS, ctx)).not.toThrow();
    expect(() => recipe.validate({ ...PARAMS, heaters: ["eq-cave"] }, ctx)).toThrow(/not a guest thermostat/);
    expect(() => recipe.validate({ ...PARAMS, heaters: ["eq-nowhere"] }, ctx)).toThrow(/not found/);
    expect(() => recipe.validate({ zone: "root", bridge: BRIDGE }, ctx)).not.toThrow();
  });

  it("recognises a thermostat by its guestMode data and its guest_order order", () => {
    const { eqs } = makeCtx();
    expect(isThermostat(eqs[1])).toBe(true);
    expect(isThermostat({ ...eqs[1], orderBindings: [] })).toBe(false);
    expect(isThermostat({ ...eqs[1], dataBindings: [] })).toBe(false);
    expect(isThermostat(null)).toBe(false);
  });
});

describe("heating catalogue", () => {
  it("describes each entrusted thermostat as a guest-heatable sensor with its seven readings, not its propertyId", () => {
    const { ctx } = makeCtx();
    const catalog = buildCatalog(ctx, new Set(), BRIDGE, new Set(["eq-temp"]), new Set(["eq-nord"]));
    const nord = catalog.find((e) => e.id === "eq-nord")!;
    expect(nord).toMatchObject({ type: "sensor", name: "Thermostat voyageur Nord", zonePath: "Gîte", guestHeatable: true });
    expect(nord.readings.map((r) => r.alias)).toEqual(["guestMode", "guestSetpoint", "preheated", "heating", "target", "cut", "ownerMode"]);
    expect(catalog.map((e) => e.id).sort()).toEqual(["eq-nord", "eq-temp"]);
    expect(catalog.find((e) => e.id === "eq-temp")).not.toHaveProperty("guestHeatable");
  });

  it("is sent with the thermostats and their readings travel as a shared sensor's", async () => {
    vi.useFakeTimers({ now: NOW });
    const { ctx, setBridge, toBridge } = makeCtx();
    const handle = createRecipe().createInstance(PARAMS, ctx);
    await flush();
    const catalog = toBridge("home_catalog")[0] as { id: string; guestHeatable?: boolean }[];
    expect(catalog.filter((e) => e.guestHeatable).map((e) => e.id)).toEqual(["eq-est", "eq-grenier", "eq-nord"]);
    setBridge("home_selection", JSON.stringify([{ equipmentId: "eq-nord", alias: "preheated" }, { equipmentId: "eq-nord", alias: "propertyId" }]));
    await vi.advanceTimersByTimeAsync(60_000);
    const readings = toBridge("home_readings").flat() as { alias: string; value: unknown }[];
    expect(readings.map((r) => [r.alias, r.value])).toEqual([["preheated", true]]);
    handle.stop();
  });
});

describe("heating commands", () => {
  async function run(commands: Record<string, unknown>[], opts: Parameters<typeof makeCtx>[0] = {}, params: Record<string, unknown> = PARAMS) {
    vi.useFakeTimers({ now: NOW });
    const house = makeCtx(opts);
    const handle = createRecipe().createInstance(params, house.ctx);
    for (const c of commands) house.sendCommand(c);
    await flush();
    handle.stop();
    return house;
  }

  it("orders the thermostat's guest_order with the wish as JSON, and reports ok", async () => {
    const { toHouse, toBridge, state, logs } = await run([heat(1), heat(2, "eq-nord", { mode: "frost" })]);
    expect(toHouse()).toEqual([
      { equipmentId: "eq-est", alias: "guest_order", value: JSON.stringify({ mode: "comfort", setpoint: 20 }) },
      { equipmentId: "eq-nord", alias: "guest_order", value: JSON.stringify({ mode: "frost", setpoint: null }) },
    ]);
    expect(results(toBridge)).toEqual([{ id: 1, ok: true }, { id: 2, ok: true }]);
    expect(String(state.get("summary"))).toContain("3 chauffages confiés");
    expect(String(state.get("summary"))).toContain("2 commandes");
    expect(logs.some((l) => l.includes("hors-gel"))).toBe(true);
  });

  it("refuses with not_entrusted first, whatever the rest of the command", async () => {
    const { toHouse, toBridge } = await run(
      [heat(1, "eq-cave", { mode: "hot" }, 120_000), heat(2, "eq-nowhere", null), heat(3, "eq-nord", { mode: "comfort", setpoint: 20 }, 5_000, 1)],
      {},
      { ...PARAMS, heaters: ["eq-est"] },
    );
    expect(results(toBridge)).toEqual([
      { id: 1, ok: false, reason: "not_entrusted" },
      { id: 2, ok: false, reason: "not_entrusted" },
      { id: 3, ok: false, reason: "not_entrusted" },
    ]);
    expect(toHouse()).toEqual([]);
  });

  it("refuses an entrusted equipment that is not a thermostat (not_a_thermostat), before the wish is read", () => {
    const { eqs } = makeCtx();
    const cave = eqs.find((e) => e.id === "eq-cave")!;
    const command = parseCommand(JSON.stringify(heat(1, "eq-cave", { mode: "hot" }))) as { command: HeatingCommand };
    expect(heatingRefusalOf(command.command, cave, new Set(["eq-cave"]), true, [], Date.now())).toBe("not_a_thermostat");
  });

  it("refuses in the order of rule 3: not_entrusted, not_a_thermostat, property, invalid_command, season", () => {
    const { eqs } = makeCtx();
    const find = (id: string) => eqs.find((e) => e.id === id)!;
    const bad = { command: { ...heat(1, "eq-grenier", { mode: "hot" }, 5_000, 1) } } as { command: HeatingCommand };
    const all = new Set(["eq-grenier", "eq-cave"]);
    // property 2 thermostat, command of property 1, bad wish, closed lodging: the property is said first.
    expect(heatingRefusalOf(bad.command, find("eq-grenier"), all, false, [], Date.now())).toBe("not_entrusted");
    // same property, bad wish, closed lodging: the wish is said before the season.
    const ok = { ...bad.command, propertyId: 2 };
    expect(heatingRefusalOf(ok, find("eq-grenier"), all, false, [], Date.now())).toBe("invalid_command");
    expect(heatingRefusalOf({ ...ok, payload: { mode: "frost" } }, find("eq-grenier"), all, false, [], Date.now())).toBe("not_heating_season");
    // not a thermostat is said before the property.
    expect(heatingRefusalOf({ ...ok, equipmentId: "eq-cave" }, find("eq-cave"), all, true, [], Date.now())).toBe("not_a_thermostat");
  });

  it("refuses an invalid wish (invalid_command), before the season", async () => {
    const bad = [
      { mode: "hot", setpoint: 20 },
      { mode: "comfort" },
      { mode: "comfort", setpoint: null },
      { mode: "comfort", setpoint: 16.5 },
      { mode: "comfort", setpoint: 22.5 },
      { mode: "comfort", setpoint: 20.3 },
      { mode: "comfort", setpoint: "20" },
      { mode: "frost", setpoint: 30 },
      null,
    ];
    // eq-grenier is closed (property 2 not preheated) and a bad wish says so first.
    const { toHouse, toBridge } = await run(bad.map((p, i) => heat(i + 1, "eq-grenier", p, 5_000, 2)));
    expect(results(toBridge)).toEqual(bad.map((_, i) => ({ id: i + 1, ok: false, reason: "invalid_command" })));
    expect(toHouse()).toEqual([]);
  });

  it("accepts the bounds and half degrees, and frost without a setpoint", () => {
    expect(wishOf({ mode: "comfort", setpoint: 17 })).toEqual({ mode: "comfort", setpoint: 17 });
    expect(wishOf({ mode: "comfort", setpoint: 22 })).toEqual({ mode: "comfort", setpoint: 22 });
    expect(wishOf({ mode: "comfort", setpoint: 19.5 })).toEqual({ mode: "comfort", setpoint: 19.5 });
    expect(wishOf({ mode: "frost", setpoint: undefined })).toEqual({ mode: "frost", setpoint: null });
  });

  it("opens the whole lodging when one entrusted thermostat of it is preheated, and no other lodging", async () => {
    // eq-est (not preheated) opens through eq-nord (preheated, same property); eq-grenier (property 2) stays shut.
    const { toHouse, toBridge } = await run([heat(1, "eq-est"), heat(2, "eq-grenier", { mode: "comfort", setpoint: 20 }, 5_000, 2)]);
    expect(results(toBridge)).toEqual([{ id: 1, ok: true }, { id: 2, ok: false, reason: "not_heating_season" }]);
    expect(toHouse().map((o) => o.equipmentId)).toEqual(["eq-est"]);
  });

  it("does not open the lodging through a preheated thermostat that is not entrusted", () => {
    const { ctx } = makeCtx();
    expect(isHeatingOpen(ctx, new Set(["eq-est"]), 1)).toBe(false);
    expect(isHeatingOpen(ctx, new Set(["eq-est", "eq-nord"]), 1)).toBe(true);
    expect(isHeatingOpen(ctx, new Set(["eq-est", "eq-nord"]), 2)).toBe(false);
  });

  it("refuses a room of another lodging than the command's", async () => {
    const { toBridge } = await run([heat(1, "eq-nord", { mode: "comfort", setpoint: 20 }, 5_000, 2)]);
    expect(results(toBridge)).toEqual([{ id: 1, ok: false, reason: "not_entrusted" }]);
  });

  it("refuses a 61 s old command (too_old) and the 21st of an hour per thermostat (rate_limited)", async () => {
    vi.useFakeTimers({ now: NOW });
    const { ctx, sendCommand, toBridge, toHouse } = makeCtx();
    const handle = createRecipe().createInstance(PARAMS, ctx);
    sendCommand(heat(1, "eq-est", { mode: "comfort", setpoint: 20 }, 61_000));
    for (let i = 0; i < 21; i++) sendCommand(heat(10 + i, "eq-est", { mode: "comfort", setpoint: 18 + (i % 4) }));
    sendCommand(heat(40, "eq-nord"));
    await flush();
    const verdicts = results(toBridge) as { id: number; ok: boolean; reason?: string }[];
    expect(verdicts[0]).toEqual({ id: 1, ok: false, reason: "too_old" });
    expect(verdicts.filter((v) => v.reason === "rate_limited").map((v) => v.id)).toEqual([30]);
    expect(verdicts.find((v) => v.id === 40)).toEqual({ id: 40, ok: true });
    expect(toHouse().filter((o) => o.equipmentId === "eq-est")).toHaveLength(20);
    handle.stop();
  });

  it("acts on a command id once", async () => {
    vi.useFakeTimers({ now: NOW });
    const { ctx, sendCommand, toHouse } = makeCtx();
    const handle = createRecipe().createInstance(PARAMS, ctx);
    sendCommand(heat(1));
    sendCommand(heat(1));
    await flush();
    expect(toHouse()).toHaveLength(1);
    handle.stop();
  });

  it("reports order_failed when the thermostat refuses (the plugin's not_occupied), and never retries", async () => {
    const { toBridge, toHouse } = await run([heat(1)], { failOrders: true });
    expect(results(toBridge)).toEqual([{ id: 1, ok: false, reason: "order_failed" }]);
    expect(toHouse()).toHaveLength(1);
  });

  it("leaves light commands as they were: a command without kind is a light", () => {
    const parsed = parseCommand(JSON.stringify({ id: 3, propertyId: 1, equipmentId: "eq-lamp", value: "on", issuedAt: "x" }));
    expect(parsed).toEqual({ command: { id: 3, kind: "light", propertyId: 1, equipmentId: "eq-lamp", value: "on", issuedAt: "x" } });
    expect(parseCommand(JSON.stringify({ id: 4, kind: "blind", propertyId: 1, equipmentId: "e", value: "on", issuedAt: "x" }))).toEqual({ id: 4 });
  });
});

describe("temperature series", () => {
  const points = Array.from({ length: 12 }, (_, i) => ({ time: `2026-12-05T${String(i).padStart(2, "0")}:00:00Z`, value: i - 3 }));

  it("sends the 10 last complete hourly means, negative ones kept, only for selected shared sensors", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-05T10:00:30Z") });
    const calls: { equipmentId: string; alias: string; from: string; aggregation: string }[] = [];
    const history: HistoryHelper = {
      query: async (q) => {
        calls.push(q);
        return { ok: true, points };
      },
    };
    const { ctx, setBridge, toBridge } = makeCtx({ history });
    const handle = createRecipe().createInstance(PARAMS, ctx);
    // eq-cave is not shared; eq-nord (a thermostat) has no temperature alias; eq-temp is shared and selected.
    setBridge(
      "home_selection",
      JSON.stringify([
        { equipmentId: "eq-temp", alias: "temperature" },
        { equipmentId: "eq-cave", alias: "temperature" },
        { equipmentId: "eq-nord", alias: "target" },
      ]),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toEqual([{ equipmentId: "eq-temp", alias: "temperature", from: "-11h", aggregation: "1h" }]);
    const [sent] = toBridge("home_series") as { equipmentId: string; alias: string; buckets: { time: string; value: number }[] }[][];
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ equipmentId: "eq-temp", alias: "temperature" });
    expect(sent[0].buckets).toEqual(points.slice(-10));
    expect(sent[0].buckets.some((b) => b.value < 0)).toBe(true);
    handle.stop();
  });

  it("sends no series for a selected shared sensor outside the zone of every entrusted thermostat", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-05T10:00:30Z") });
    const calls: { equipmentId: string }[] = [];
    const history: HistoryHelper = {
      query: async (q) => {
        calls.push(q);
        return { ok: true, points };
      },
    };
    const { ctx, eqs, setBridge, toBridge } = makeCtx({ history });
    eqs.push({
      id: "eq-dehors",
      name: "Sonde extérieure",
      type: "sensor",
      zoneId: "root",
      dataBindings: [{ alias: "temperature", category: "temperature", unit: "°C", value: 3, lastUpdated: ISO(NOW) }],
      orderBindings: [],
    });
    const handle = createRecipe().createInstance({ ...PARAMS, sensors: ["eq-temp", "eq-dehors"] }, ctx);
    setBridge(
      "home_selection",
      JSON.stringify([
        { equipmentId: "eq-dehors", alias: "temperature" },
        { equipmentId: "eq-temp", alias: "temperature" },
      ]),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls.map((c) => c.equipmentId)).toEqual(["eq-temp"]);
    const [sent] = toBridge("home_series") as { equipmentId: string }[][];
    expect(sent.map((x) => x.equipmentId)).toEqual(["eq-temp"]);
    handle.stop();
  });

  it("retries a refused history read at the next tick", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-05T10:00:30Z") });
    let refuse = true;
    const history: HistoryHelper = {
      query: async () => {
        if (refuse) throw new Error("history rate limit");
        return { ok: true, points };
      },
    };
    const { ctx, setBridge, toBridge } = makeCtx({ history });
    const handle = createRecipe().createInstance(PARAMS, ctx);
    setBridge("home_selection", JSON.stringify([{ equipmentId: "eq-temp", alias: "temperature" }]));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(toBridge("home_series")).toEqual([]);
    refuse = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(toBridge("home_series")).toHaveLength(1);
    handle.stop();
  });

  it("keeps finite points, 10 at most", () => {
    expect(temperatureBucketsOf([{ time: "a", value: -2 }, { time: "b", value: Number.NaN }, { time: "c", value: 3 }])).toEqual([
      { time: "a", value: -2 },
      { time: "c", value: 3 },
    ]);
  });
});
