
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
      .replace(/\b(limited|ltd|pvt|private|public|india)\b/g, "")
      .replace(/[^a-z0-9]/g, "");
  }

  function filingKindLabel(kind) {
    const labels = {
      drhp: "DRHP Filed",
      udrhp: "UDRHP Filed",
      rhp: "RHP Filed"
    };

    return labels[String(kind || "").toLowerCase()]
      || "IPO Filing Found";
  }

  async function readFilingKind(kind) {
    try {
      const response = await fetch(
        `https://fin.ejiapi.com/api/ipo/filings?kind=${encodeURIComponent(kind)}&limit=200`,
        { method: "GET", headers }
      );

      if (!response.ok) {
        return {
          kind,
          data: [],
          error: `${kind.toUpperCase()} filings API request failed (HTTP ${response.status})`
        };
      }

      const result = await response.json();

      if (!Array.isArray(result.data)) {
        return {
          kind,
          data: [],
          error: `${kind.toUpperCase()} filings data format is invalid`
        };
      }

      return {
        kind,
        data: result.data,
        error: null
      };

    } catch (error) {
      return {
        kind,
        data: [],
        error: `${kind.toUpperCase()} filings request failed: ${error.message}`
      };
    }
  }

  try {
    const [
      ipoResponse,
      gmpResponse,
      ...filingResults
    ] = await Promise.all([
      fetch("https://fin.ejiapi.com/api/ipo?limit=500", {
        method: "GET",
        headers
      }),

      fetch("https://fin.ejiapi.com/api/ipo/gmp?days=90", {
        method: "GET",
        headers
      }),

      readFilingKind("drhp"),
      readFilingKind("udrhp"),
      readFilingKind("rhp")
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

    // GMP DATA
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
      gmpError = `GMP API request failed (HTTP ${gmpResponse.status})`;
    }

    // DRHP + UDRHP + RHP FILINGS
    const filingErrors = filingResults
      .filter(result => result.error)
      .map(result => result.error);

    const filingList = filingResults.flatMap(
      result => result.data
    );

    // EXISTING IPO RECORDS
    const combinedIPOs = [...ipoData.data];

    filingList.forEach(filing => {
      const companyName =
        filing.company || filing.name || "";

      const filingName = normalizeName(companyName);

      if (!filingName) return;

      const kind = String(
        filing.kind || ""
      ).toLowerCase();

      const existingIndex = combinedIPOs.findIndex(ipo => {
        const existingName = normalizeName(
          ipo.company || ipo.name
        );

        return existingName &&
          existingName === filingName;
      });

      const filingDate =
        filing.filedOn || filing.date || null;

      const filingInfo = {
        filingKind: kind,
        filingStatus: filingKindLabel(kind),
        filingDate,
        filingUrl: filing.url || null,
        filingSource: filing.source || "SEBI",
        drhpFiled: kind === "drhp"
      };

      if (existingIndex !== -1) {
        const current = combinedIPOs[existingIndex];

        combinedIPOs[existingIndex] = {
          ...current,
          ...filingInfo,

          drhpFiled: Boolean(
            current.drhpFiled || kind === "drhp"
          ),

          status: current.status || "upcoming"
        };

      } else {
        combinedIPOs.push({
          company: companyName,
          name: companyName,
          symbol: "",
          kind,
          status: "upcoming",
          segment: "N/A",
          type: "N/A",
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

    // GMP MATCHING
    function findGmp(ipo) {
      const symbol = String(
        ipo.symbol || ""
      ).toUpperCase().trim();

      if (symbol) {
        const symbolMatch = gmpList.find(item =>
          String(item.symbol || "")
            .toUpperCase()
            .trim() === symbol
        );

        if (symbolMatch) return symbolMatch;
      }

      const companyName = normalizeName(
        ipo.company || ipo.name
      );

      if (!companyName) return null;

      return gmpList.find(item =>
        normalizeName(item.name || item.company)
          === companyName
      ) || null;
    }

    // MERGE IPO AND GMP DATA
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

      return {
        ...ipo,

        gmp: gmpValue,

        gmpPct:
          record && record.gmpPct != null &&
          Number.isFinite(Number(record.gmpPct))
            ? Number(record.gmpPct)
            : null,

        gmpLow:
          record && record.gmpLow != null &&
          Number.isFinite(Number(record.gmpLow))
            ? Number(record.gmpLow)
            : null,

        gmpHigh:
          record && record.gmpHigh != null &&
          Number.isFinite(Number(record.gmpHigh))
            ? Number(record.gmpHigh)
            : null,

        impliedPrice:
          record && record.impliedPrice != null &&
          Number.isFinite(Number(record.impliedPrice))
            ? Number(record.impliedPrice)
            : null,

        gmpAsOf: record
          ? record.asOf || null
          : null,

        gmpSource: record
          ? record.source || "EJI"
          : null,

        estimatedRetailProfit:
          gmpValue !== null && lotSize !== null
            ? gmpValue * lotSize
            : null,

        gmpAvailable: gmpValue !== null
      };
    });

    return res.status(200).json({
      ...ipoData,

      data: updatedIPOs,

      filings: filingList,

      filingsStatus:
        filingErrors.length === 0
          ? "success"
          : filingList.length > 0
            ? "partial"
            : "unavailable",

      filingsError:
        filingErrors.length
          ? filingErrors.join("; ")
          : null,

      filingKindsChecked: [
        "drhp",
        "udrhp",
        "rhp"
      ],

      gmpStatus: gmpError
        ? "unavailable"
        : "success",

      gmpError,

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
