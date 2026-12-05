
// Vercel serverless function: save this file as /api/buyback.js
// Uses the same EJI_API_KEY environment variable already used by /api/ipo.js.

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
      : "public, s-maxage=900, stale-while-revalidate=1800"
  );

  const headers = {
    "x-api-key": apiKey,
    Accept: "application/json"
  };

  function first(...values) {
    return values.find(
      value => value !== undefined &&
      value !== null &&
      value !== ""
    );
  }

  function parseAmount(text) {
    const value = String(text || "");

    const patterns = [
      /(?:buyback|buy\s*back)\s*(?:price|at)?\s*(?:of|:)?\s*(?:rs\.?|₹)\s*([\d,]+(?:\.\d+)?)/i,
      /(?:price|at)\s*(?:rs\.?|₹)\s*([\d,]+(?:\.\d+)?)/i,
      /(?:rs\.?|₹)\s*([\d,]+(?:\.\d+)?)\s*(?:per\s+share)?/i
    ];

    for (const pattern of patterns) {
      const match = value.match(pattern);

      if (match) {
        const amount = Number(match[1].replace(/,/g, ""));

        if (Number.isFinite(amount) && amount > 0) {
          return amount;
        }
      }
    }

    return null;
  }

  function parseIssueSize(text, row) {
    const direct = first(
      row.issueSize,
      row.issueSizeCr,
      row.aggregateAmount,
      row.amountCr
    );

    if (direct !== undefined) {
      const n = Number(direct);

      if (Number.isFinite(n)) {
        return row.issueSizeCr != null || row.amountCr != null
          ? "₹ " + n.toLocaleString("en-IN") + " Cr"
          : "₹ " + n.toLocaleString("en-IN");
      }
    }

    const match = String(text || "").match(
      /(?:aggregate|total|issue)\s*(?:size|amount|consideration)?\s*(?:of|up to|not exceeding|:)?\s*(?:rs\.?|₹)\s*([\d,.]+)\s*(crore|cr|lakh|lac)?/i
    );

    if (!match) return null;

    return "₹ " + match[1] +
      (match[2]
        ? " " + match[2]
            .replace(/^crore$/i, "Cr")
            .replace(/^lakh$/i, "Lakh")
        : "");
  }

  function parseRatio(text, row) {
    const direct = first(
      row.entitlementRatio,
      row.acceptanceRatio,
      row.ratio
    );

    if (direct) return String(direct);

    const match = String(text || "").match(
      /(?:entitlement|ratio)[^\d]{0,20}(\d+\s*:\s*\d+)/i
    );

    return match ? match[1].replace(/\s/g, " ") : null;
  }

  function parseOfferType(text) {
    const value = String(text || "").toLowerCase();

    if (value.includes("open market")) return "Open Market";
    if (value.includes("tender")) return "Tender Offer";

    return "Buyback";
  }

  function parseDate(value) {
    if (!value) return null;

    const d = new Date(value);

    return Number.isNaN(d.getTime())
      ? null
      : d.toISOString().slice(0, 10);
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
        String(a.date || "") > String(b.date || "") ? a : b
      );

      const close = Number(
        first(latest.close, latest.last, latest.price)
      );

      return Number.isFinite(close) && close > 0
        ? close
        : null;

    } catch {
      return null;
    }
  }

  try {
    const historyStart = new Date();

    historyStart.setFullYear(
      historyStart.getFullYear() - 1
    );

    const startDate = historyStart.toISOString().slice(0, 10);

    const response = await fetch(
      "https://fin.ejiapi.com/api/market/corporate-actions?type=buyback&start=" +
      startDate,
      {
        method: "GET",
        headers
      }
    );

    const payload = await response.json();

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

      const buybackPrice = first(
        row.buybackPrice,
        row.buyback_price,
        row.price,
        parseAmount(subject)
      );

      return {
        company: company || symbol || "Company",
        symbol: symbol || null,
        exchange: row.exchange || row.source || "NSE / BSE",
        subject,

        buybackPrice:
          buybackPrice != null
            ? Number(buybackPrice)
            : null,

        recordDate: parseDate(
          first(
            row.recordDate,
            row.record_date,
            row.exDate,
            row.ex_date
          )
        ),

        openDate: parseDate(
          first(
            row.openDate,
            row.open_date,
            row.openingDate
          )
        ),

        closeDate: parseDate(
          first(
            row.closeDate,
            row.close_date,
            row.closingDate
          )
        ),

        issueSize: parseIssueSize(subject, row),

        buybackType: parseOfferType(
          subject || row.method || row.buybackType
        ),

        entitlementRatio: parseRatio(subject, row),

        currentPrice: null,
        premiumPct: null,

        status: (() => {
          const rawStatus = String(
            row.status || ""
          ).toLowerCase();

          if (/open|active|ongoing/.test(rawStatus)) {
            return "open";
          }

          if (/closed|complete|expired/.test(rawStatus)) {
            return "closed";
          }

          return "upcoming";
        })(),

        sourceUrl:
          row.url ||
          row.sourceUrl ||
          "https://www.nseindia.com/market-data/public-issues-tender"
      };
    });

    // Fetch latest available end-of-day prices.
    const uniqueSymbols = [
      ...new Set(
        records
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

    for (const row of records) {
      if (
        row.symbol &&
        prices[row.symbol] != null
      ) {
        row.currentPrice = prices[row.symbol];
      }

      if (
        row.buybackPrice != null &&
        row.currentPrice != null &&
        row.currentPrice > 0
      ) {
        row.premiumPct =
          ((row.buybackPrice - row.currentPrice) /
            row.currentPrice) * 100;
      }
    }

    return res.status(200).json({
      status: "success",
      updatedAt: new Date().toISOString(),
      source: "EJI exchange-derived corporate actions",
      data: records
    });

  } catch (error) {
    console.error("Buyback API error:", error);

    return res.status(500).json({
      error: "Unable to load buyback disclosures",
      details: error.message
    });
  }
}
