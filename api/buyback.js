// Vercel serverless function: /api/buyback.js
// Uses the existing EJI_API_KEY environment variable.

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
      : "public, s-maxage=900, stale-while-revalidate=1800"
  );

  const headers = {
    "x-api-key": apiKey,
    Accept: "application/json"
  };

  function first(...values) {
    return values.find(
      value =>
        value !== undefined &&
        value !== null &&
        value !== ""
    );
  }

  function numberValue(value) {
    if (value == null || value === "") return null;

    const n = Number(
      String(value).replace(/[₹,\s]/g, "")
    );

    return Number.isFinite(n) && n > 0 ? n : null;
  }

  // Supports ISO dates and common DD-MM-YYYY formats.
  function parseDate(value) {
    if (!value) return null;

    const text = String(value).trim();

    const iso = text.match(
      /^(\d{4})-(\d{2})-(\d{2})/
    );

    if (iso) {
      return `${iso[1]}-${iso[2]}-${iso[3]}`;
    }

    const indian = text.match(
      /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/
    );

    if (indian) {
      const day = indian[1].padStart(2, "0");
      const month = indian[2].padStart(2, "0");
      const year = indian[3];

      return `${year}-${month}-${day}`;
    }

    const d = new Date(text);

    if (Number.isNaN(d.getTime())) return null;

    return d.toISOString().slice(0, 10);
  }

  // Indian local date, avoiding UTC date mismatch.
  function todayIndia() {
    const parts = new Intl.DateTimeFormat(
      "en-CA",
      {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
      }
    ).formatToParts(new Date());

    const get = type =>
      parts.find(p => p.type === type)?.value;

    return `${get("year")}-${get("month")}-${get("day")}`;
  }

  function parseAmount(text) {
    const value = String(text || "");

    const patterns = [
      /(?:buyback|buy\s*back)\s*(?:price|at)?\s*(?:of|:)?\s*(?:rs\.?|₹)\s*([\d,]+(?:\.\d+)?)/i,
      /(?:price|at)\s*(?:rs\.?|₹)\s*([\d,]+(?:\.\d+)?)/i,
      /(?:rs\.?|₹)\s*([\d,]+(?:\.\d+)?)(?:\s*per\s+share)?/i
    ];

    for (const pattern of patterns) {
      const match = value.match(pattern);

      if (match) {
        const amount = Number(
          match[1].replace(/,/g, "")
        );

        if (Number.isFinite(amount) && amount > 0) {
          return amount;
        }
      }
    }

    return null;
  }

  function parseIssueSize(text, row) {
    const direct = first(
      row.issueSizeCr,
      row.amountCr,
      row.issueSize,
      row.aggregateAmount
    );

    if (direct != null) {
      const n = numberValue(direct);

      if (n != null) {
        const isCr =
          row.issueSizeCr != null ||
          row.amountCr != null;

        return (
          "₹ " +
          n.toLocaleString("en-IN") +
          (isCr ? " Cr" : "")
        );
      }
    }

    const match = String(text || "").match(
      /(?:aggregate|total|issue)\s*(?:size|amount|consideration)?\s*(?:of|up to|not exceeding|:)?\s*(?:rs\.?|₹)\s*([\d,.]+)\s*(crore|cr|lakh|lac)?/i
    );

    if (!match) return null;

    let unit = match[2] || "";

    if (/crore|cr/i.test(unit)) unit = "Cr";
    if (/lakh|lac/i.test(unit)) unit = "Lakh";

    return `₹ ${match[1]}${unit ? " " + unit : ""}`;
  }

  function parseRatio(text, row) {
    const direct = first(
      row.entitlementRatio,
      row.entitlement_ratio
    );

    if (direct != null) return String(direct);

    const match = String(text || "").match(
      /(?:entitlement|eligible)\s*(?:ratio)?[^\d]{0,20}(\d+\s*:\s*\d+)/i
    );

    return match
      ? match[1].replace(/\s/g, " ")
      : null;
  }

  function parseAcceptanceRatio(text, row) {
    const direct = first(
      row.acceptanceRatio,
      row.acceptance_ratio
    );

    if (direct != null) return String(direct);

    const match = String(text || "").match(
      /acceptance\s*ratio[^\d]{0,20}(\d+\s*:\s*\d+)/i
    );

    return match
      ? match[1].replace(/\s/g, " ")
      : null;
  }

  function parseOfferType(text, row) {
    const value = String(
      first(row.method, row.buybackType, text, "")
    ).toLowerCase();

    if (value.includes("open market")) {
      return "Open Market";
    }

    if (value.includes("tender")) {
      return "Tender Offer";
    }

    return "Buyback";
  }

  // Dates take priority over provider status.
  function getStatus(row) {
    const today = todayIndia();

    const openDate = row.openDate;
    const closeDate = row.closeDate;

    if (openDate && closeDate) {
      if (today < openDate) return "upcoming";

      if (today >= openDate && today <= closeDate) {
        return "open";
      }

      if (today > closeDate) return "closed";
    }

    const raw = String(row.status || "").toLowerCase();

    if (/closed|complete|expired/.test(raw)) {
      return "closed";
    }

    if (/open|active|ongoing/.test(raw)) {
      return "open";
    }

    return "unknown";
  }

  async function getLatestClose(symbol) {
    if (!symbol) return null;

    try {
      const since = new Date();
      since.setDate(since.getDate() - 20);

      const url =
        "https://fin.ejiapi.com/api/market/equity/" +
        encodeURIComponent(symbol) +
        "/history?start=" +
        since.toISOString().slice(0, 10);

      const response = await fetch(url, { headers });

      if (!response.ok) return null;

      const result = await response.json();

      const rows = Array.isArray(result.data)
        ? result.data
        : [];

      if (!rows.length) return null;

      const latest = rows.reduce((a, b) =>
        String(a.date || "") > String(b.date || "")
          ? a
          : b
      );

      return numberValue(
        first(latest.close, latest.last, latest.price)
      );

    } catch {
      return null;
    }
  }

  try {
    const historyStart = new Date();

    historyStart.setFullYear(
      historyStart.getFullYear() - 1
    );

    const startDate = historyStart
      .toISOString()
      .slice(0, 10);

    const url =
      "https://fin.ejiapi.com/api/market/corporate-actions?type=buyback&start=" +
      startDate;

    const response = await fetch(url, {
      method: "GET",
      headers
    });

    let payload;

    try {
      payload = await response.json();
    } catch {
      return res.status(502).json({
        error: "Invalid JSON received from EJI"
      });
    }

    if (!response.ok) {
      return res.status(
        response.status === 401 ? 502 : response.status
      ).json({
        error: "Buyback corporate-actions feed request failed",
        details:
          payload?.detail ||
          payload?.title ||
          `HTTP ${response.status}`
      });
    }

    if (!Array.isArray(payload.data)) {
      return res.status(502).json({
        error: "Invalid buyback data format received from provider"
      });
    }

    const records = payload.data.map(row => {
      const subject = String(
        first(
          row.subject,
          row.purpose,
          row.description,
          row.details,
          ""
        )
      ).trim();

      const company = first(
        row.company,
        row.companyName,
        row.name,
        row.issuer,
        row.company_name
      );

      const symbol = first(
        row.symbol,
        row.nseSymbol,
        row.ticker
      );

      const buybackPrice = numberValue(
        first(
          row.buybackPrice,
          row.buyback_price,
          row.tenderPrice,
          row.tender_price,
          parseAmount(subject)
        )
      );

      return {
        company: company || symbol || "Company",

        symbol: symbol || null,

        exchange:
          row.exchange ||
          row.source ||
          "NSE / BSE",

        subject,

        buybackPrice,

        // Record Date and Ex-Date are separate.
        recordDate: parseDate(
          first(
            row.recordDate,
            row.record_date
          )
        ),

        exDate: parseDate(
          first(
            row.exDate,
            row.ex_date
          )
        ),

        openDate: parseDate(
          first(
            row.openDate,
            row.open_date,
            row.openingDate,
            row.opening_date,
            row.offerStartDate
          )
        ),

        closeDate: parseDate(
          first(
            row.closeDate,
            row.close_date,
            row.closingDate,
            row.closing_date,
            row.offerEndDate
          )
        ),

        issueSize: parseIssueSize(subject, row),

        buybackType: parseOfferType(subject, row),

        entitlementRatio: parseRatio(subject, row),

        acceptanceRatio: parseAcceptanceRatio(subject, row),

        currentPrice: null,

        premiumPct: null,

        status: "unknown",

        sourceUrl:
          row.url ||
          row.sourceUrl ||
          row.source_url ||
          "https://www.nseindia.com/market-data/public-issues-tender"
      };
    });

    // Remove duplicate records using symbol and subject.
    const uniqueRecords = [
      ...new Map(
        records.map(row => [
          `${row.symbol || row.company}|${row.subject}|${row.exDate || ""}`,
          row
        ])
      ).values()
    ];

    // Fetch latest available closing prices.
    const uniqueSymbols = [
      ...new Set(
        uniqueRecords
          .map(row => row.symbol)
          .filter(Boolean)
      )
    ].slice(0, 12);

    const prices = {};

    await Promise.all(
      uniqueSymbols.map(async symbol => {
        prices[symbol] = await getLatestClose(symbol);
      })
    );

    for (const row of uniqueRecords) {
      row.status = getStatus(row);

      if (row.symbol && prices[row.symbol] != null) {
        row.currentPrice = prices[row.symbol];
      }

      if (
        row.buybackPrice != null &&
        row.currentPrice != null &&
        row.currentPrice > 0
      ) {
        row.premiumPct =
          (
            (row.buybackPrice - row.currentPrice) /
            row.currentPrice
          ) * 100;
      }
    }

    return res.status(200).json({
      status: "success",
      updatedAt: new Date().toISOString(),
      source: "EJI corporate actions",
      count: uniqueRecords.length,
      data: uniqueRecords
    });

  } catch (error) {
    console.error("Buyback API error:", error);

    return res.status(500).json({
      error: "Unable to load buyback disclosures",
      details: error.message
    });
  }
}
