// PostgreSQL veri katmanı (Supabase yerine kendi sunucumuzdaki PostgreSQL).
//
// server.js'teki mevcut sorguları değiştirmemek için supabase-js'in bu projede
// kullanılan alt kümesini birebir taklit eden küçük bir sorgu oluşturucu sunar:
//   from(t).select(cols).eq().neq().in().not(col,"in",'("a","b")').gte().lte()
//          .order(col,{ascending}).limit(n).single().maybeSingle()
//   from(t).insert(obj|[obj]).select().single()
//   from(t).update(obj).eq(...).select().single()
//   from(t).delete().eq(...)
// Sonuç her zaman { data, error } biçimindedir (supabase-js ile aynı).
// İlişkili tablo seçimi de desteklenir: "*, leads(name, campus)" (çoktan-bire)
// ve "*, appointments(scheduled_at)" (birden-çoka).

import pg from "pg";

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DB_POOL_MAX || 5),
  idleTimeoutMillis: 30000,
});

pool.on("error", (e) => console.error("PostgreSQL bağlantı hatası:", e.message));

const IDENT = /^[a-z_][a-z0-9_]*$/;
function id(name) {
  if (!IDENT.test(name)) throw new Error(`Geçersiz alan/tablo adı: ${name}`);
  return `"${name}"`;
}

// "*, leads(name, campus)" → { cols: ["*"], embeds: [{ table: "leads", cols: [...] }] }
function parseSelect(sel = "*") {
  const parts = [];
  let depth = 0, cur = "";
  for (const ch of sel) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());

  const cols = [], embeds = [];
  for (const p of parts) {
    const m = p.match(/^([a-z_][a-z0-9_]*)\s*\((.*)\)$/);
    if (m) embeds.push({ table: m[1], cols: m[2].split(",").map((s) => s.trim()).filter(Boolean) });
    else cols.push(p);
  }
  return { cols: cols.length ? cols : ["*"], embeds };
}

const singular = (t) => (t.endsWith("s") ? t.slice(0, -1) : t);

function colList(cols) {
  return cols.map((c) => (c === "*" ? "*" : id(c))).join(", ");
}

class Query {
  constructor(table) {
    this.table = table;
    this.op = "select";
    this.sel = "*";
    this.filters = [];
    this.orders = [];
    this.limitN = null;
    this.mode = null; // "single" | "maybe"
    this.returning = false;
    this.payload = null;
  }

  select(sel = "*") {
    if (this.op === "select") this.sel = sel;
    else { this.returning = true; this.sel = sel; }
    return this;
  }
  insert(payload) { this.op = "insert"; this.payload = payload; return this; }
  update(payload) { this.op = "update"; this.payload = payload; return this; }
  delete() { this.op = "delete"; return this; }

  eq(col, v) { this.filters.push({ col, op: "eq", v }); return this; }
  neq(col, v) { this.filters.push({ col, op: "neq", v }); return this; }
  gt(col, v) { this.filters.push({ col, op: ">", v }); return this; }
  gte(col, v) { this.filters.push({ col, op: ">=", v }); return this; }
  lt(col, v) { this.filters.push({ col, op: "<", v }); return this; }
  lte(col, v) { this.filters.push({ col, op: "<=", v }); return this; }
  in(col, arr) { this.filters.push({ col, op: "in", v: arr }); return this; }
  is(col, v) { this.filters.push({ col, op: "eq", v }); return this; }
  not(col, op, v) {
    if (op === "in") {
      const list = String(v).replace(/^\(|\)$/g, "").split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
      this.filters.push({ col, op: "notin", v: list });
    } else if (op === "is" && (v === null || v === "null")) {
      this.filters.push({ col, op: "neq", v: null });
    } else if (op === "eq") {
      this.filters.push({ col, op: "neq", v });
    } else {
      throw new Error(`Desteklenmeyen not() işlemi: ${op}`);
    }
    return this;
  }
  order(col, opts = {}) { this.orders.push({ col, asc: opts.ascending !== false }); return this; }
  limit(n) { this.limitN = n; return this; }
  single() { this.mode = "single"; return this; }
  maybeSingle() { this.mode = "maybe"; return this; }

  where(params) {
    if (!this.filters.length) return "";
    const parts = this.filters.map(({ col, op, v }) => {
      const c = id(col);
      if (op === "eq") { if (v === null) return `${c} IS NULL`; params.push(v); return `${c} = $${params.length}`; }
      if (op === "neq") { if (v === null) return `${c} IS NOT NULL`; params.push(v); return `${c} IS DISTINCT FROM $${params.length}`; }
      if (op === "in") { params.push(v); return `${c} = ANY($${params.length})`; }
      if (op === "notin") { params.push(v); return `NOT (${c} = ANY($${params.length}))`; }
      params.push(v);
      return `${c} ${op} $${params.length}`;
    });
    return " WHERE " + parts.join(" AND ");
  }

  async run() {
    const params = [];
    const { cols, embeds } = parseSelect(this.sel);
    let sql;

    if (this.op === "select") {
      sql = `SELECT ${colList(cols)} FROM ${id(this.table)}${this.where(params)}`;
      if (this.orders.length) sql += " ORDER BY " + this.orders.map((o) => `${id(o.col)} ${o.asc ? "ASC" : "DESC"}`).join(", ");
      if (this.limitN != null) { params.push(this.limitN); sql += ` LIMIT $${params.length}`; }
    } else if (this.op === "insert") {
      const rows = Array.isArray(this.payload) ? this.payload : [this.payload];
      if (!rows.length) return { data: [], error: null };
      const keys = [...new Set(rows.flatMap((r) => Object.keys(r).filter((k) => r[k] !== undefined)))];
      const values = rows.map((r) => "(" + keys.map((k) => { params.push(r[k] === undefined ? null : r[k]); return `$${params.length}`; }).join(", ") + ")");
      sql = `INSERT INTO ${id(this.table)} (${keys.map(id).join(", ")}) VALUES ${values.join(", ")} RETURNING *`;
    } else if (this.op === "update") {
      const keys = Object.keys(this.payload).filter((k) => this.payload[k] !== undefined);
      if (!keys.length) return { data: null, error: { message: "Güncellenecek alan yok" } };
      const sets = keys.map((k) => { params.push(this.payload[k]); return `${id(k)} = $${params.length}`; });
      sql = `UPDATE ${id(this.table)} SET ${sets.join(", ")}${this.where(params)} RETURNING *`;
    } else if (this.op === "delete") {
      sql = `DELETE FROM ${id(this.table)}${this.where(params)} RETURNING *`;
    }

    const { rows } = await pool.query(sql, params);

    if (embeds.length && rows.length) await this.attachEmbeds(rows, embeds);

    const wantRows = this.op === "select" || this.returning;
    if (!wantRows) return { data: null, error: null };

    if (this.mode === "single") {
      if (rows.length !== 1) return { data: null, error: { message: `Tek satır bekleniyordu, ${rows.length} bulundu`, code: "PGRST116" } };
      return { data: rows[0], error: null };
    }
    if (this.mode === "maybe") {
      if (rows.length > 1) return { data: null, error: { message: `En fazla bir satır bekleniyordu, ${rows.length} bulundu` } };
      return { data: rows[0] || null, error: null };
    }
    return { data: rows, error: null };
  }

  // İlişkili tabloyu ikinci sorguyla çekip satırlara ekler.
  async attachEmbeds(rows, embeds) {
    for (const e of embeds) {
      const toOneFk = `${singular(e.table)}_id`;      // appointments.lead_id → leads
      const toManyFk = `${singular(this.table)}_id`;  // leads.id ← appointments.lead_id
      const cols = e.cols.includes("*") ? ["*"] : e.cols;

      if (toOneFk in rows[0]) {
        const ids = [...new Set(rows.map((r) => r[toOneFk]).filter((v) => v != null))];
        const sel = cols.includes("*") ? "*" : colList([...new Set([...cols, "id"])]);
        const { rows: rel } = ids.length
          ? await pool.query(`SELECT ${sel} FROM ${id(e.table)} WHERE "id" = ANY($1)`, [ids])
          : { rows: [] };
        const byId = new Map(rel.map((r) => [r.id, r]));
        for (const r of rows) {
          const hit = byId.get(r[toOneFk]);
          r[e.table] = hit ? pick(hit, cols) : null;
        }
      } else {
        const ids = rows.map((r) => r.id);
        const sel = cols.includes("*") ? "*" : colList([...new Set([...cols, toManyFk])]);
        const { rows: rel } = await pool.query(
          `SELECT ${sel} FROM ${id(e.table)} WHERE ${id(toManyFk)} = ANY($1)`, [ids]
        );
        const groups = new Map();
        for (const r of rel) {
          if (!groups.has(r[toManyFk])) groups.set(r[toManyFk], []);
          groups.get(r[toManyFk]).push(pick(r, cols));
        }
        for (const r of rows) r[e.table] = groups.get(r.id) || [];
      }
    }
  }

  // supabase-js gibi doğrudan await edilebilsin
  then(resolve, reject) {
    return this.run()
      .catch((e) => ({ data: null, error: { message: e.message } }))
      .then(resolve, reject);
  }
}

function pick(row, cols) {
  if (cols.includes("*")) return row;
  return Object.fromEntries(cols.map((c) => [c, row[c]]));
}

export const db = {
  from: (table) => new Query(table),
};
