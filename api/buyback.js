// Vercel serverless function: /api/buyback.js
// Uses the existing EJI_API_KEY environment variable.
export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const apiKey = process.env.EJI_API_KEY;
  if (!apiKey) return res.status(500).json({ error: "EJI_API_KEY is missing in Vercel" });
  const forceRefresh = req.query?.refresh === "1";
  res.setHeader("Cache-Control", forceRefresh ? "no-store, no-cache, must-revalidate" : "no-store, max-age=0, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  const headers = { "x-api-key": apiKey, Accept: "application/json" };

  function first(...values) { return values.find(v => v !== undefined && v !== null && v !== ""); }
  function numberValue(value) {
    if (value == null || value === "") return null;
    const n = Number(String(value).replace(/[₹,\s]/g, ""));
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  function parseDate(value) {
    if (!value) return null;
    if (typeof value === "number") {
      const d = new Date(value < 1e12 ? value * 1000 : value);
      return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0,10);
    }
    const text = String(value).trim();
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const indian = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (indian) return `${indian[3]}-${indian[2].padStart(2,"0")}-${indian[1].padStart(2,"0")}`;
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0,10);
  }
  function todayIndia() {
    const p = new Intl.DateTimeFormat("en-CA", {timeZone:"Asia/Kolkata",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
    const get = t => p.find(x => x.type === t)?.value;
    return `${get("year")}-${get("month")}-${get("day")}`;
  }
  function parseAmount(text) {
    const patterns = [/(?:buyback|buy\s*back)\s*(?:price|at)?\s*(?:of|:)?\s*(?:rs\.?|₹)\s*([\d,]+(?:\.\d+)?)/i,/(?:price|at)\s*(?:rs\.?|₹)\s*([\d,]+(?:\.\d+)?)/i,/(?:rs\.?|₹)\s*([\d,]+(?:\.\d+)?)(?:\s*per\s+share)?/i];
    for (const re of patterns) { const m = String(text || "").match(re); if (m) { const n = Number(m[1].replace(/,/g,"")); if (Number.isFinite(n) && n > 0) return n; } }
    return null;
  }
  function parseIssueSize(text,row) {
    const direct = first(row.issueSizeCr,row.issue_size_cr,row.amountCr,row.amount_cr,row.issueSize,row.issue_size,row.aggregateAmount,row.aggregate_amount);
    if (direct != null) { const n=numberValue(direct); if(n!=null) return `₹ ${n.toLocaleString("en-IN")}${row.issueSizeCr!=null||row.issue_size_cr!=null||row.amountCr!=null||row.amount_cr!=null?" Cr":""}`; }
    const m=String(text||"").match(/(?:aggregate|total|issue)\s*(?:size|amount|consideration)?\s*(?:of|up to|not exceeding|:)?\s*(?:rs\.?|₹)\s*([\d,.]+)\s*(crore|cr|lakh|lac)?/i);
    if(!m)return null; let unit=m[2]||""; if(/crore|cr/i.test(unit))unit="Cr"; if(/lakh|lac/i.test(unit))unit="Lakh"; return `₹ ${m[1]}${unit?" "+unit:""}`;
  }
  function parseRatio(text,row) {
    const d=first(row.entitlementRatio,row.entitlement_ratio,row.ratio); if(d!=null)return String(d);
    const m=String(text||"").match(/(?:entitlement|eligible)\s*(?:ratio)?[^\d]{0,20}(\d+\s*:\s*\d+)/i); return m?m[1].replace(/\s/g," "):null;
  }
  function parseOfferType(text,row) {
    const v=String(first(row.method,row.buybackType,row.buyback_type,row.offerType,row.offer_type,text,"")).toLowerCase();
    if(v.includes("open market"))return "Open Market"; if(v.includes("tender"))return "Tender Offer"; return "Buyback";
  }
  function statusFrom(row,openDate,closeDate,recordDate) {
    const today=todayIndia();
    if(openDate&&closeDate){if(today<openDate)return "upcoming";if(today<=closeDate)return "open";return "closed";}
    const raw=String(first(row.status,row.currentStatus,row.current_status,row.offerStatus,row.offer_status,row.buybackStatus,row.buyback_status,row.eventStatus,row.event_status,"")).toLowerCase();
    if(/closed|complete|expired|ended/.test(raw))return "closed";
    if(/open|active|ongoing|live/.test(raw))return "open";
    if(/upcoming|announced|scheduled|forthcoming/.test(raw))return "upcoming";
    if(openDate)return today<openDate?"upcoming":"open";
    if(closeDate)return today>closeDate?"closed":"open";
    // When the provider supplies only Record Date, don't label old events upcoming.
    if(recordDate)return recordDate>today?"upcoming":"closed";
    return "upcoming";
  }
  async function getLatestClose(symbol) {
    if(!symbol)return null;
    try {
      const since=new Date(); since.setDate(since.getDate()-20);
      const url="https://fin.ejiapi.com/api/market/equity/"+encodeURIComponent(symbol)+"/history?start="+since.toISOString().slice(0,10);
      const response=await fetch(url,{headers}); if(!response.ok)return null;
      const result=await response.json(); const rows=Array.isArray(result.data)?result.data:[]; if(!rows.length)return null;
      const latest=rows.reduce((a,b)=>String(a.date||"")>String(b.date||"")?a:b);
      return numberValue(first(latest.close,latest.last,latest.price));
    } catch { return null; }
  }
  try {
    const historyStart=new Date(); historyStart.setFullYear(historyStart.getFullYear()-1);
    const startDate=historyStart.toISOString().slice(0,10);
    const url="https://fin.ejiapi.com/api/market/corporate-actions?type=buyback&start="+startDate;
    const response=await fetch(url,{method:"GET",headers});
    let payload; try { payload=await response.json(); } catch { return res.status(502).json({error:"Invalid JSON received from EJI"}); }
    if(!response.ok)return res.status(response.status===401?502:response.status).json({error:"Buyback corporate-actions feed request failed",details:payload?.detail||payload?.title||`HTTP ${response.status}`});
    if(!Array.isArray(payload.data))return res.status(502).json({error:"Invalid buyback data format received from provider"});

    const records=payload.data.map(row=>{
      const subject=String(first(row.subject,row.purpose,row.description,row.details,row.actionDescription,row.action_description,"")).trim();
      const company=first(row.company,row.companyName,row.company_name,row.name,row.issuer,row.issuerName,row.issuer_name);
      const symbol=first(row.symbol,row.nseSymbol,row.nse_symbol,row.ticker,row.securitySymbol,row.security_symbol);
      const recordDate=parseDate(first(row.recordDate,row.record_date,row.recordDateOfCorporateAction,row.record_date_of_corporate_action));
      const openDate=parseDate(first(row.openDate,row.open_date,row.openingDate,row.opening_date,row.offerStartDate,row.offer_start_date,row.tenderStartDate,row.tender_start_date,row.buybackStartDate,row.buyback_start_date,row.tenderingPeriodStartDate,row.tendering_period_start_date));
      const closeDate=parseDate(first(row.closeDate,row.close_date,row.closingDate,row.closing_date,row.offerEndDate,row.offer_end_date,row.tenderEndDate,row.tender_end_date,row.buybackEndDate,row.buyback_end_date,row.tenderingPeriodEndDate,row.tendering_period_end_date));
      return {
        company:company||symbol||"Company", symbol:symbol||null,
        exchange:first(row.exchange,row.source,"NSE / BSE"), subject,
        buybackPrice:numberValue(first(row.buybackPrice,row.buyback_price,row.tenderPrice,row.tender_price,row.offerPrice,row.offer_price,parseAmount(subject))),
        recordDate, exDate:parseDate(first(row.exDate,row.ex_date)), openDate, closeDate,
        issueSize:parseIssueSize(subject,row), buybackType:parseOfferType(subject,row),
        entitlementRatio:parseRatio(subject,row),
        acceptanceRatio:first(row.acceptanceRatio,row.acceptance_ratio)||null,
        currentPrice:null,premiumPct:null,
        status:statusFrom(row,openDate,closeDate,recordDate),
        sourceUrl:first(row.url,row.sourceUrl,row.source_url,"https://www.nseindia.com/market-data/public-issues-tender")
      };
    });
    const uniqueRecords=[...new Map(records.map(row=>[`${row.symbol||row.company}|${row.subject}|${row.exDate||row.recordDate||""}`,row])).values()];
    const symbols=[...new Set(uniqueRecords.map(row=>row.symbol).filter(Boolean))].slice(0,12);
    const prices={}; await Promise.all(symbols.map(async s=>{prices[s]=await getLatestClose(s);}));
    for(const row of uniqueRecords){if(row.symbol&&prices[row.symbol]!=null)row.currentPrice=prices[row.symbol];if(row.buybackPrice!=null&&row.currentPrice!=null&&row.currentPrice>0)row.premiumPct=((row.buybackPrice-row.currentPrice)/row.currentPrice)*100;}
    return res.status(200).json({status:"success",updatedAt:new Date().toISOString(),source:"EJI exchange-derived corporate actions",count:uniqueRecords.length,data:uniqueRecords});
  } catch(error) {
    console.error("Buyback API error:",error);
    return res.status(500).json({error:"Unable to load buyback disclosures",details:error.message});
  }
}
