// SafeCore Occupational Health — Cloudflare Worker (versi Durable Object)
// Cocok dengan index.html & dashboard.html versi sinkron baru (tidak perlu diubah).
//
// Perubahan dibanding versi KV:
//  - Data disimpan di satu Durable Object (SQLite) yang memproses permintaan satu per satu,
//    sehingga dua orang yang menyimpan bersamaan TIDAK lagi saling menimpa.
//  - Data lama di KV (d:<kunci> / semua_data_scoh) otomatis disalin sekali ke Durable Object.
//    KV tidak dihapus (jadi cadangan).
//  - /api/sync-all WAJIB membawa kode akses karyawan (header X-SC-Key = secret EMPLOYEE_KEY)
//    atau login admin (dari situs sendiri). Percobaan gagal dibatasi lajunya.
//  - Seluruh /dashboard* dikunci Basic Auth (butuh "run_worker_first": true di wrangler.jsonc).

import { DurableObject } from "cloudflare:workers";

const DATA_PREFIX = "d:";
const LEGACY_KEY = "semua_data_scoh";
const MAKS_NILAI = 24 * 1024 * 1024; // batas satu nilai, dalam byte
const MAKS_BODY = 26 * 1024 * 1024;  // batas ukuran permintaan
const UKURAN_POTONGAN = 400000;      // karakter per baris SQLite (batas baris 2 MB)

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { ...JSON_HEADERS, ...extra } });

// Hanya kunci data ini yang boleh disinkronkan
function kunciBoleh(k) {
  if (typeof k !== "string" || !k || k.length > 100) return false;
  if (/_draft$/.test(k)) return false;
  return /^p3k_[A-Za-z0-9_]+$/.test(k) || k === "sc_boxes" || k === "sc_employee_url";
}

// Identitas record — HARUS sama dengan fungsi idOf() di klien
function h(s) {
  let x = 5381, i = s.length;
  while (i) x = ((x << 5) + x) ^ s.charCodeAt(--i);
  return (x >>> 0).toString(36) + "." + s.length.toString(36);
}
function idOf(r) {
  return r && typeof r === "object" && r.id != null ? "i:" + r.id : "h:" + h(JSON.stringify(r));
}
function parseArray(v) {
  if (v === null || v === undefined || v === "") return [];
  try {
    const a = JSON.parse(v);
    return Array.isArray(a) ? a : null;
  } catch {
    return null;
  }
}
const ukuranByte = (s) => new TextEncoder().encode(s).length;

// ───────────────────────── Durable Object: penyimpanan data ─────────────────────────
export class SyncStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS data (k TEXT NOT NULL, i INTEGER NOT NULL, v TEXT NOT NULL, PRIMARY KEY (k, i))");
      this.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
      const sudah = this.sql.exec("SELECT v FROM meta WHERE k = 'migrasi_kv'").toArray();
      if (sudah.length === 0) {
        await this.migrasiDariKV(env); // jika gagal, error dilempar dan akan dicoba lagi di permintaan berikutnya
        this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('migrasi_kv', '1')");
      }
    });
  }

  async migrasiDariKV(env) {
    const kv = env.DB_MONITORING;
    if (!kv) return;
    const masuk = {};
    // 1) format sangat lama (satu objek besar)
    const lamaText = await kv.get(LEGACY_KEY);
    if (lamaText) {
      try {
        const lama = JSON.parse(lamaText);
        for (const [k, v] of Object.entries(lama)) {
          if (kunciBoleh(k)) masuk[k] = typeof v === "string" ? v : JSON.stringify(v);
        }
      } catch { /* data lama rusak: abaikan */ }
    }
    // 2) format per-kunci (lebih baru, menimpa yang lama)
    let cursor;
    do {
      const daftar = await kv.list({ prefix: DATA_PREFIX, cursor });
      for (const { name } of daftar.keys) {
        const k = name.slice(DATA_PREFIX.length);
        if (!kunciBoleh(k)) continue;
        const v = await kv.get(name);
        if (v !== null) masuk[k] = v;
      }
      cursor = daftar.list_complete ? undefined : daftar.cursor;
    } while (cursor);
    for (const [k, v] of Object.entries(masuk)) this.tulis(k, v);
  }

  baca(k) {
    const baris = this.sql.exec("SELECT v FROM data WHERE k = ? ORDER BY i", k).toArray();
    return baris.length ? baris.map((b) => b.v).join("") : null;
  }

  tulis(k, nilai) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM data WHERE k = ?", k);
      if (nilai.length === 0) {
        this.sql.exec("INSERT INTO data (k, i, v) VALUES (?, 0, '')", k);
        return;
      }
      for (let i = 0, n = 0; i < nilai.length; i += UKURAN_POTONGAN, n++) {
        this.sql.exec("INSERT INTO data (k, i, v) VALUES (?, ?, ?)", k, n, nilai.slice(i, i + UKURAN_POTONGAN));
      }
    });
  }

  async bacaSemua() {
    const hasil = {};
    for (const b of this.sql.exec("SELECT k, v FROM data ORDER BY k, i")) {
      if (!kunciBoleh(b.k)) continue;
      hasil[b.k] = (hasil[b.k] || "") + b.v;
    }
    return hasil;
  }

  // Tidak ada "await" antara baca dan tulis, jadi seluruh proses ini atomik.
  async simpan(body) {
    const { key, value, ops } = body || {};
    if (typeof key !== "string" || !key) return { status: 400, data: { sukses: false, error: "Data tidak valid" } };
    // Kunci yang tidak diizinkan (draft, akun, tema, dll.) diabaikan tanpa error
    if (!kunciBoleh(key)) return { status: 200, data: { sukses: true, diabaikan: true } };

    const lama = this.baca(key);
    let baru;

    if (ops && typeof ops === "object") {
      // Klien baru: terapkan selisih pada array yang tersimpan
      let arr = parseArray(lama);
      if (arr === null) arr = [];
      const peta = new Map();
      arr.forEach((r) => peta.set(idOf(r), r));
      (Array.isArray(ops.del) ? ops.del : []).forEach((id) => peta.delete(id));
      (Array.isArray(ops.upsert) ? ops.upsert : []).forEach((r) => peta.set(idOf(r), r));
      baru = JSON.stringify(Array.from(peta.values()));
    } else if (value !== undefined) {
      const daftarBaru = parseArray(value);
      if (Array.isArray(daftarBaru) && typeof value === "string" && value.trim().startsWith("[")) {
        // Klien lama kirim array penuh: hanya tambah/ubah, tidak pernah menghapus
        const daftarLama = parseArray(lama) || [];
        const peta = new Map();
        daftarLama.forEach((r) => peta.set(idOf(r), r));
        daftarBaru.forEach((r) => peta.set(idOf(r), r));
        baru = JSON.stringify(Array.from(peta.values()));
      } else {
        baru = typeof value === "string" ? value : JSON.stringify(value); // nilai tunggal (mis. alamat)
      }
    } else {
      return { status: 400, data: { sukses: false, error: "Data tidak valid" } };
    }

    if (ukuranByte(baru) > MAKS_NILAI) return { status: 413, data: { sukses: false, error: "Data terlalu besar" } };
    this.tulis(key, baru);
    return { status: 200, data: { sukses: true } };
  }
}

// ───────────────────────── Keamanan ─────────────────────────

// Bandingkan teks tanpa bocor waktu (untuk Basic Auth)
async function samaAman(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let beda = 0;
  for (let i = 0; i < x.length; i++) beda |= x[i] ^ y[i];
  return beda === 0;
}

async function cekLoginAdmin(request, env) {
  if (!env.ADMIN_USER || !env.ADMIN_PASS) return false;
  const header = request.headers.get("Authorization") || "";
  const [scheme, encoded] = header.split(" ");
  if (scheme !== "Basic" || !encoded) return false;
  let teks;
  try {
    teks = atob(encoded);
  } catch {
    return false;
  }
  const i = teks.indexOf(":"); // sandi boleh mengandung ":"
  if (i < 0) return false;
  const okUser = await samaAman(teks.slice(0, i), env.ADMIN_USER);
  const okPass = await samaAman(teks.slice(i + 1), env.ADMIN_PASS);
  return okUser && okPass;
}

// Permintaan dianggap berasal dari situs sendiri bila browser menandainya same-origin
// (Sec-Fetch-Site), atau Origin/Referer cocok. curl/skrip luar biasanya tidak lolos.
function dariSitusSendiri(request, url) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("Origin");
  if (origin) return origin === url.origin;
  const ref = request.headers.get("Referer");
  if (ref) {
    try {
      return new URL(ref).origin === url.origin;
    } catch {
      return false;
    }
  }
  return false;
}

// Akses ke API: (a) kode akses karyawan yang cocok dengan secret EMPLOYEE_KEY, atau
// (b) admin yang login Basic Auth DAN permintaan berasal dari situs sendiri (mencegah CSRF).
// Bila EMPLOYEE_KEY belum diset, jalur (a) tertutup (aman secara bawaan).
async function cekAkses(request, env, url) {
  const kode = request.headers.get("X-SC-Key");
  if (kode && env.EMPLOYEE_KEY && (await samaAman(kode, env.EMPLOYEE_KEY))) return true;
  if (dariSitusSendiri(request, url) && (await cekLoginAdmin(request, env))) return true;
  return false;
}

// Pembatas laju (binding "ratelimits" di wrangler.jsonc). Bila binding belum ada, dilewati.
async function bolehLewat(env, namaBinding, request) {
  const rl = env[namaBinding];
  if (!rl) return true;
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "anonim";
    const { success } = await rl.limit({ key: ip });
    return success;
  } catch {
    return true; // jangan blokir pengguna bila pembatas bermasalah
  }
}

const tolakLaju = () => json({ sukses: false, error: "Terlalu banyak permintaan, coba lagi sebentar" }, 429, { "Retry-After": "30" });

// ───────────────────────── Router ─────────────────────────
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.toLowerCase();

    // 1. Seluruh jalur /dashboard* dikunci (Basic Auth)
    if (path.startsWith("/dashboard")) {
      if (!(await cekLoginAdmin(request, env))) {
        return new Response("Akses Ditolak: Halaman ini khusus pemilik.", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="Area Khusus Pemilik"' },
        });
      }
      return env.ASSETS.fetch(request);
    }

    // 2. Jalur sinkron data
    if (path === "/api/sync-all") {
      try {
        if (request.method !== "GET" && request.method !== "POST") {
          return new Response("Method tidak diizinkan", { status: 405, headers: { Allow: "GET, POST" } });
        }
        if (!(await cekAkses(request, env, url))) {
          // Batasi tebak-tebakan kode: percobaan gagal dihitung per IP
          if (!(await bolehLewat(env, "RL_GAGAL", request))) return tolakLaju();
          return json({ sukses: false, error: "Kode akses diperlukan" }, 403);
        }
        const stub = env.SYNC_STORE.get(env.SYNC_STORE.idFromName("utama"));

        if (request.method === "GET") {
          if (!(await bolehLewat(env, "RL_BACA", request))) return tolakLaju();
          return json(await stub.bacaSemua());
        }

        if (!(await bolehLewat(env, "RL_TULIS", request))) return tolakLaju();
        const panjang = parseInt(request.headers.get("Content-Length") || "0", 10);
        if (panjang > MAKS_BODY) return json({ sukses: false, error: "Data terlalu besar" }, 413);
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ sukses: false, error: "JSON tidak valid" }, 400);
        }
        const hasil = await stub.simpan(body);
        return json(hasil.data, hasil.status);
      } catch (err) {
        return json({ sukses: false, error: err.message }, 500);
      }
    }

    // 3. Berkas internal tidak boleh dibuka publik
    if (/^\/(worker\.js|wrangler\.jsonc?|package(-lock)?\.json|\.assetsignore|\.git|\.dev\.vars|node_modules)/.test(path)) {
      return new Response("Not found", { status: 404 });
    }

    // 4. Halaman lain (index.html) bebas dibuka karyawan
    return env.ASSETS.fetch(request);
  },
};
