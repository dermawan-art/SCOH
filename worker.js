export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Fungsi pengecekan login admin (Basic Auth)
    const cekLoginAdmin = () => {
      const authHeader = request.headers.get("Authorization");
      if (!authHeader) return false;
      const [scheme, encoded] = authHeader.split(" ");
      if (scheme !== "Basic" || !encoded) return false;
      const [user, pass] = atob(encoded).split(":");
      return user === env.ADMIN_USER && pass === env.ADMIN_PASS;
    };

    // 1. Kunci akses khusus halaman dashboard.html
    if (url.pathname === "/dashboard" || url.pathname === "/dashboard.html") {
      if (!cekLoginAdmin()) {
        return new Response("Akses Ditolak: Halaman ini khusus pemilik.", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Basic realm="Area Khusus Pemilik"',
          },
        });
      }
      return env.ASSETS.fetch(request);
    }

    // 2. Jalur terpadu /api/sync-all untuk membaca (GET) & menyimpan (POST) data
    if (url.pathname === "/api/sync-all") {
      // Ambil data dari KV (menggunakan env.DB_MONITORING sesuai pengaturan Anda)
      if (request.method === "GET") {
        const dataTersimpan = await env.DB_MONITORING.get("semua_data_scoh");
        return new Response(dataTersimpan || "{}", {
          headers: { "Content-Type": "application/json" },
        });
      }

      // Simpan & gabungkan data baru dari index.html maupun dashboard.html
      if (request.method === "POST") {
        try {
          const { key, value } = await request.json();
          if (!key || value === undefined) {
            return new Response("Data tidak valid", { status: 400 });
          }

          const lamaText = await env.DB_MONITORING.get("semua_data_scoh");
          const semuaData = lamaText ? JSON.parse(lamaText) : {};

          // Coba gabungkan array jika formatnya JSON Array agar data lama tidak tertimpa
          try {
            const daftarBaru = JSON.parse(value);
            const daftarLama = semuaData[key] ? JSON.parse(semuaData[key]) : [];

            if (Array.isArray(daftarBaru) && Array.isArray(daftarLama)) {
              const mapData = new Map();
              daftarLama.forEach((item) => mapData.set(item.id || JSON.stringify(item), item));
              daftarBaru.forEach((item) => mapData.set(item.id || JSON.stringify(item), item));
              semuaData[key] = JSON.stringify(Array.from(mapData.values()));
            } else {
              semuaData[key] = value;
            }
          } catch {
            // Jika value berupa teks biasa (bukan array JSON), simpan langsung
            semuaData[key] = value;
          }

          await env.DB_MONITORING.put("semua_data_scoh", JSON.stringify(semuaData));

          return new Response(JSON.stringify({ sukses: true }), {
            headers: { "Content-Type": "application/json" },
          });
        } catch (err) {
          return new Response(JSON.stringify({ sukses: false, error: err.message }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
      }
    }

    // 3. Halaman index.html bebas dibuka karyawan
    return env.ASSETS.fetch(request);
  },
};
