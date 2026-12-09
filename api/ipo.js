
export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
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
    Accept: "application/json"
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

  async function readJson(url) {
    const response = await fetch(url, {
      method: "GET",
      headers
    });

    let payload = {};

    try {
      payload = await response.json();
    } catch {
      payload = {};
    }

    if (!response.ok) {
      const error = new Error(
        payload?.detail ||
        payload?.title ||
        `EJI API request failed (HTTP ${response.status})`
      );

      error.status = response.status;
      throw error;
    }

    return payload;
  }

  // =====================================
  // INDIVIDUAL IPO DETAILS API
  // =====================================

  const symbol = String(req.query?.symbol || "").trim();
  const section = String(
    req.query?.section || "overview"
  ).trim().toLowerCase();

  if (symbol) {

    if (!/^[A-Za-z0-9._-]{1,40}$/.test(symbol)) {
      return res.status(400).json({
        error: "Invalid IPO symbol"
      });
    }

    const encodedSymbol = encodeURIComponent(symbol);
    const openDate = String(req.query?.openDate || "").trim();
    if (openDate && !/^\d{4}-\d{2}-\d{2}$/.test(openDate)) {
      return res.status(400).json({ error: "Invalid openDate; expected YYYY-MM-DD" });
    }

    let endpoint;

    if (section === "subscription") {
      endpoint =
        `/api/ipo/${encodedSymbol}/subscription?history=true`;
    }

    else if (section === "gmp") {
      endpoint =
        `/api/ipo/${encodedSymbol}/gmp`;
    }

    else if (section === "financials") {
      endpoint =
        `/api/ipo/${encodedSymbol}/documents`;
    }

    else if (section === "overview") {
      endpoint =
        `/api/ipo/${encodedSymbol}`;
    }

    else {
      return res.status(400).json({
        error: "Unsupported IPO detail section"
      });
    }

    try {

      const separator = endpoint.includes("?") ? "&" : "?";
      const detailUrl = openDate
        ? `https://fin.ejiapi.com${endpoint}${separator}openDate=${encodeURIComponent(openDate)}`
        : `https://fin.ejiapi.com${endpoint}`;
      const result = await readJson(detailUrl);

      const data = result.data;

      if (section === "financials") {

        const documents = Array.isArray(data)
          ? data
          : Array.isArray(data?.documents)
          ? data.documents
          : Array.isArray(data?.data)
          ? data.data
          : [];

        return res.status(200).json({
          ...result,
          data: documents,
          financialStatementsAvailable: false,
          note:
            "EJI provides official offer-document links; financial statement values must be read from the linked RHP or reports."
        });
      }

      return res.status(200).json(result);

    } catch (error) {

      return res.status(
        error.status === 401
          ? 502
          : (error.status || 502)
      ).json({
        error: `Unable to load IPO ${section} data`,
        details: error.message
      });
    }
  }

  // =====================================
  // IPO FILING DATA
  // =====================================

  async function readFilingKind(kind) {

    try {

      const result = await readJson(
        `https://fin.ejiapi.com/api/ipo/filings?kind=${encodeURIComponent(kind)}&limit=200`
      );

      return {
        kind,
        data: Array.isArray(result.data)
          ? result.data
          : [],
        error: null
      };

    } catch (error) {

      return {
        kind,
        data: [],
        error:
          `${kind.toUpperCase()} filings request failed: ${error.message}`
      };
    }
  }

  // =====================================
  // MAIN IPO DATA
  // =====================================

  try {

    const [
      ipoResponse,
      gmpResponse,
      ...filingResults
    ] = await Promise.all([

      fetch(
        "https://fin.ejiapi.com/api/ipo?limit=500",
        {
          method: "GET",
          headers
        }
      ),

      fetch(
        "https://fin.ejiapi.com/api/ipo/gmp?days=90",
        {
          method: "GET",
          headers
        }
      ),

      readFilingKind("drhp"),
      readFilingKind("udrhp"),
      readFilingKind("rhp")

    ]);

    let ipoData = {};

    try {
      ipoData = await ipoResponse.json();
    } catch {
      ipoData = {};
    }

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

    // =====================================
    // GMP DATA
    // =====================================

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

      gmpError =
        `GMP API request failed (HTTP ${gmpResponse.status})`;

    }

    // =====================================
    // FILING DATA MERGE
    // =====================================

    const filingErrors = filingResults
      .filter(result => result.error)
      .map(result => result.error);

    const filingList = filingResults.flatMap(
      result => result.data
    );

    const combinedIPOs = [...ipoData.data];

    filingList.forEach(filing => {

      const companyName =
        filing.company ||
        filing.name ||
        "";

      const filingName = normalizeName(companyName);

      if (!filingName) return;

      const kind = String(
        filing.kind || ""
      ).toLowerCase();

      const existingIndex = combinedIPOs.findIndex(
        ipo => {
          const existingName = normalizeName(
            ipo.company || ipo.name
          );

          return existingName &&
            existingName === filingName;
        }
      );

      const filingInfo = {
        filingKind: kind,
        filingStatus: filingKindLabel(kind),
        filingDate:
          filing.filedOn ||
          filing.date ||
          null,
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
          )
        };

      } else {

        // Filing alone does not confirm an IPO opening date.

        combinedIPOs.push({

          company: companyName,
          name: companyName,
          symbol: "",
          kind,
          status: "upcoming",
          segment: "unknown",
          type: "unknown",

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

    // =====================================
    // MATCH GMP WITH IPO
    // =====================================

    function findGmp(ipo) {

      const symbolValue = String(
        ipo.symbol || ""
      ).toUpperCase().trim();

      if (symbolValue) {

        const match = gmpList.find(
          item =>
            String(item.symbol || "")
              .toUpperCase()
              .trim() === symbolValue
        );

        if (match) return match;
      }

      const companyName = normalizeName(
        ipo.company || ipo.name
      );

      if (!companyName) return null;

      return gmpList.find(
        item =>
          normalizeName(item.name || item.company) ===
          companyName
      ) || null;
    }

    // =====================================
    // FINAL IPO RESPONSE
    // =====================================

    const updatedIPOs = combinedIPOs.map(ipo => {

      const record = findGmp(ipo);

      const numeric = value =>
        value != null &&
        value !== "" &&
        Number.isFinite(Number(value))
          ? Number(value)
          : null;

      const gmpValue = numeric(record?.gmp);
      const lotSize = numeric(ipo.lotSize);

      return {

        ...ipo,

        gmp: gmpValue,
        gmpPct: numeric(record?.gmpPct),
        gmpLow: numeric(record?.gmpLow),
        gmpHigh: numeric(record?.gmpHigh),

        impliedPrice: numeric(
          record?.impliedPrice
        ),

        gmpAsOf: record?.asOf || null,

        gmpSource:
          record?.source ||
          (record ? "EJI" : null),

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

      gmpStatus:
        gmpError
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
