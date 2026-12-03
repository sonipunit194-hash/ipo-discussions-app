export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  // API key Vercel Environment Variables se aayegi
  const apiKey = process.env.EJI_API_KEY;

  if (!apiKey) {
    return res.status(500).json({
      error: "EJI_API_KEY is missing in Vercel"
    });
  }

  // Cache: normal request = 5 minutes
  // Manual refresh = no cache
  const forceRefresh = req.query?.refresh === "1";

  res.setHeader(
    "Cache-Control",
    forceRefresh
      ? "no-store, no-cache, must-revalidate"
      : "public, s-maxage=300, stale-while-revalidate=600"
  );

  const headers = {
    "x-api-key": apiKey,
    "Accept": "application/json"
  };

  try {
    // IPO details aur recent GMP ek saath fetch
    const [ipoResponse, gmpResponse] = await Promise.all([
      fetch(
        "https://fin.ejiapi.com/api/ipo?limit=500",
        { method: "GET", headers }
      ),
      fetch(
        "https://fin.ejiapi.com/api/ipo/gmp?days=90",
        { method: "GET", headers }
      )
    ]);

    const ipoData = await ipoResponse.json();

    if (!ipoResponse.ok) {
      return res.status(502).json({
        error: "EJI IPO API request failed",
        details: ipoData
      });
    }

    if (!Array.isArray(ipoData.data)) {
      return res.status(502).json({
        error: "Invalid IPO data received from EJI"
      });
    }

    // GMP response ko safely read karo
    let gmpList = [];
    let gmpError = null;

    if (gmpResponse.ok) {
      const gmpData = await gmpResponse.json();

      if (Array.isArray(gmpData.data)) {
        gmpList = gmpData.data;
      } else {
        gmpError = "GMP data format is invalid";
      }
    } else {
      gmpError = "GMP API request failed";
    }

    // Company names ko matching ke liye normalize karo
    function normalizeName(value) {
      return String(value || "")
        .toLowerCase()
        .replace(/\b(limited|ltd|pvt|private|public)\b/g, "")
        .replace(/[^a-z0-9]/g, "");
    }

    // Har IPO ka matching GMP record dhoondo
    function findGmp(ipo) {
      const symbol = String(ipo.symbol || "").toUpperCase();

      if (symbol) {
        const symbolMatch = gmpList.find(item =>
          String(item.symbol || "").toUpperCase() === symbol
        );

        if (symbolMatch) return symbolMatch;
      }

      const companyName = normalizeName(ipo.company);

      if (!companyName) return null;

      return gmpList.find(item => {
        const gmpName = normalizeName(item.name);
        return gmpName && gmpName === companyName;
      }) || null;
    }

    // IPO details ke saath GMP merge karo
    const updatedIPOs = ipoData.data.map(ipo => {
      const record = findGmp(ipo);

      const gmpValue =
        record && Number.isFinite(Number(record.gmp))
          ? Number(record.gmp)
          : null;

      const lotSize =
        Number.isFinite(Number(ipo.lotSize))
          ? Number(ipo.lotSize)
          : null;

      const retailProfit =
        gmpValue !== null && lotSize !== null
          ? gmpValue * lotSize
          : null;

      return {
        ...ipo,

        gmp: gmpValue,

        gmpPct:
          record && record.gmpPct != null
            ? Number(record.gmpPct)
            : null,

        gmpLow:
          record && record.gmpLow != null
            ? Number(record.gmpLow)
            : null,

        gmpHigh:
          record && record.gmpHigh != null
            ? Number(record.gmpHigh)
            : null,

        impliedPrice:
          record && record.impliedPrice != null
            ? Number(record.impliedPrice)
            : null,

        gmpAsOf: record ? record.asOf || null : null,

        gmpSource: record
          ? record.source || "EJI"
          : null,

        estimatedRetailProfit: retailProfit,

        gmpAvailable: gmpValue !== null
      };
    });

    return res.status(200).json({
      ...ipoData,

      data: updatedIPOs,

      gmpStatus: gmpError ? "unavailable" : "success",

      gmpError: gmpError,

      gmpDisclaimer:
        "GMP is unofficial grey-market information. It is not a guaranteed listing price or investment advice.",

      gmpProvider: "EJI API"
    });

  } catch (error) {
    return res.status(500).json({
      error: "IPO API server error",
      details: error.message
    });
  }
}
