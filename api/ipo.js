
export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const apiKey = process.env.EJI_API_KEY;

  if (!apiKey) {
    return res.status(500).json({
      error: "EJI_API_KEY is missing in Vercel"
    });
  }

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

  function normalizeName(value) {
    return String(value || "")
      .toLowerCase()
      .replace(/\b(limited|ltd|pvt|private|public)\b/g, "")
      .replace(/[^a-z0-9]/g, "");
  }

  try {
    const [ipoResponse, gmpResponse, filingResponse] =
      await Promise.all([
        fetch("https://fin.ejiapi.com/api/ipo?limit=500", {
          method: "GET",
          headers
        }),

        fetch("https://fin.ejiapi.com/api/ipo/gmp?days=90", {
          method: "GET",
          headers
        }),

        fetch("https://fin.ejiapi.com/api/ipo/filings?kind=drhp&limit=200", {
          method: "GET",
          headers
        })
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

    // GMP data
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

    // DRHP filings
    let filingList = [];
    let filingError = null;

    if (filingResponse.ok) {
      const filingData = await filingResponse.json();

      if (Array.isArray(filingData.data)) {
        filingList = filingData.data;
      } else {
        filingError = "DRHP data format is invalid";
      }
    } else {
      filingError = "DRHP filings API request failed";
    }

    // Existing IPO records mein DRHP information merge karo
    const combinedIPOs = [...ipoData.data];

    filingList.forEach(filing => {
      const filingName = normalizeName(filing.company);

      if (!filingName) return;

      const existingIndex = combinedIPOs.findIndex(ipo =>
        normalizeName(ipo.company || ipo.name) === filingName
      );

      const filingInfo = {
        drhpFiled: true,
        filingStatus: "DRHP Filed",
        filingKind: filing.kind || "drhp",
        filingDate: filing.filedOn || null,
        filingUrl: filing.url || null,
        filingSource: filing.source || "SEBI"
      };

      if (existingIndex !== -1) {
        combinedIPOs[existingIndex] = {
          ...combinedIPOs[existingIndex],
          ...filingInfo
        };
      } else {
        combinedIPOs.push({
          company: filing.company,
          name: filing.company,
          symbol: "",
          status: "upcoming",
          segment: "",
          type: "",
          ...filingInfo,
          priceBandLow: null,
          priceBandHigh: null,
          issuePrice: null,
          lotSize: null,
          issueSizeCr: null,
          openDate: null,
          closeDate: null,
          allotmentDate: null,
          listingDate: null
        });
      }
    });

    // GMP matching
    function findGmp(ipo) {
      const symbol = String(ipo.symbol || "").toUpperCase();

      if (symbol) {
        const symbolMatch = gmpList.find(item =>
          String(item.symbol || "").toUpperCase() === symbol
        );

        if (symbolMatch) return symbolMatch;
      }

      const companyName = normalizeName(ipo.company || ipo.name);

      if (!companyName) return null;

      return gmpList.find(item =>
        normalizeName(item.name) === companyName
      ) || null;
    }

    // IPO aur GMP merge
    const updatedIPOs = combinedIPOs.map(ipo => {
      const record = findGmp(ipo);

      const gmpValue =
        record &&
        record.gmp != null &&
        record.gmp !== "" &&
        Number.isFinite(Number(record.gmp))
          ? Number(record.gmp)
          : null;

      const lotSize =
        ipo.lotSize != null &&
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

      filings: filingList,

      filingsStatus: filingError
        ? "unavailable"
        : "success",

      filingsError: filingError,

      gmpStatus: gmpError
        ? "unavailable"
        : "success",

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
