export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. Kunci akses ke halaman dashboard.html & API pembaca data
    if (
      url.pathname === "/dashboard" ||
      url.pathname === "/dashboard.html" ||
      url.pathname === "/api/data"
    ) {
      const authHeader = request.headers.get("Authorization");
      let isAuthorized = false;

      if (authHeader) {
        const [scheme, encoded] = authHeader.split(" ");
        if (scheme === "Basic") {
          const decoded = atob(encoded);
          const [user, pass] = decoded.split(":");
          if (user === env.ADMIN_USER && pass === env.ADMIN_PASS) {
            isAuthorized = true;
          }
        }
      }

      if (!isAuthorized) {
        return new Response("Akses Ditolak: Halaman ini khusus pemilik.", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Basic realm="Area Khusus Pemilik"',
          },
        });
      }

      // Kirim seluruh data dari Cloudflare KV ke dashboard.html
      if (url.pathname === "/api/data") {
        const dataTersimpan = await env.DB_MONITORING.get("semua_data_scoh");
        return new Response(dataTersimpan || "{}", {
          headers: { "Content-Type": "application/json" },
        });
      }

      return env.ASSETS.fetch(request);
    }

    // 2. Terima dan gabungkan data otomatis dari index.html karyawan
    if (url.pathname === "/api/kirim" && request.method === "POST") {
      try {
        const { key, value } = await request.json();
        if (!key || !value) {
          return new Response("Data tidak valid", { status: 400 });
        }

        const lamaText = await env.DB_MONITORING.get("semua_data_scoh");
        const semuaData = lamaText ? JSON.parse(lamaText) : {};

        const daftarBaru = JSON.parse(value);
        const daftarLama = semuaData[key] ? JSON.parse(semuaData[key]) : [];

        // Gabungkan data baru dengan data lama tanpa duplikat berdasarkan ID
        if (Array.isArray(daftarBaru) && Array.isArray(daftarLama)) {
          const mapData = new Map();
          daftarLama.forEach((item) => mapData.set(item.id || JSON.stringify(item), item));
          daftarBaru.forEach((item) => mapData.set(item.id || JSON.stringify(item), item));
          semuaData[key] = JSON.stringify(Array.from(mapData.values()));
        } else {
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

    // 3. Halaman index.html bebas dibuka karyawan
    return env.ASSETS.fetch(request);
  },
};
