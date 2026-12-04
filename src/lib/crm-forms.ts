// Structured discovery forms (Jon 2026-10-07: "specific questions we want to
// ask" — modeled on his GHL custom-field sections). Jon's rep ask (same day):
// Home and Land are PARALLEL forms that both OPEN with the same core block
// (address, APN, motivation, price, timeline…), then branch — Land digs into
// zoning/utilities, Home digs into the majors (HVAC, water heater, roof…).
// Answers live in CrmOpportunity.formData {formKey: {field: value}}.
import { isDevNetworkName, isAgentNetworkName } from "./dispo-buyers";

// `sensitive` fields are SELLER-side intel (motivation, their number, offers, urgency) — kept
// OUT of the buyer-facing property PDF (Jon 2026-10-26: "leave out what we don't want buyers
// to know"). Everything else is a property/land characteristic that's safe to share.
export type FormField =
  | { key: string; label: string; type: "text" | "textarea"; hint?: string; sensitive?: boolean }
  | { key: string; label: string; type: "money"; hint?: string; sensitive?: boolean }
  // 💵 one range field (low → high), always $-formatted; stores two keys so existing data stays
  | { key: string; label: string; type: "moneyrange"; keyLow: string; keyHigh: string; hint?: string; sensitive?: boolean }
  | { key: string; label: string; type: "select"; options: string[]; sensitive?: boolean }
  | { key: string; label: string; type: "checks"; options: string[]; sensitive?: boolean };

export type CrmForm = { key: string; name: string; emoji: string; fields: FormField[] };

// Land buyer sell-points — shared by the Land Details form + the CRM feature filter.
// Flood zone / Wetlands removed (Jon 2026-10-26): they're NEGATIVES, not buyer sell-points,
// and already captured by the "Flood zone?" / "Wetlands?" selects in the Land Details form.
export const LAND_FEATURES = ["Waterfront / lake frontage", "Water view", "Creek / river on property", "Pond on property", "Paved road frontage", "Dirt / gravel road access", "Corner lot", "Cleared / build-ready", "Wooded / treed", "Flat / level", "Gentle slope", "Mountain / hill views", "Fenced", "Mineral rights included", "Off-grid", "Gated community"];

// Shared opener — identical on Home and Land so reps build one habit.
const CORE: FormField[] = [
  { key: "address", label: "Property address for sale", type: "text", hint: "Confirm the address — any other properties they need to sell?" },
  { key: "apn", label: "APN", type: "text" },
  { key: "urgency", label: "Ready to sell today?", type: "select", options: ["Yes — hard offer & contract today", "Depends on offer — soft offer today", "No — get details & nurture"], sensitive: true },
  { key: "motivation", label: "Motivation", type: "textarea", hint: "Dig deep — why sell, why now, how does it feel?", sensitive: true },
  { key: "duration", label: "How long have they dealt with this?", type: "text", sensitive: true },
  { key: "agent", label: "Tried an agent / already listed?", type: "text", sensitive: true },
  { key: "wants", label: "Amount they want/need $", type: "text", sensitive: true },
  { key: "offers", label: "Offers they've received", type: "text", sensitive: true },
  { key: "creative", label: "Open to creative? (Sub2 / seller finance)", type: "textarea", sensitive: true },
  { key: "occupancy", label: "Occupancy", type: "select", options: ["Vacant", "Owner-occupied", "Tenant", "Squatter", "Unknown"] },
  { key: "timeline", label: "Vacancy / close timeline", type: "text" },
];

export const CRM_FORMS: CrmForm[] = [
  {
    key: "property", name: "Home Details", emoji: "🏡",
    fields: [
      ...CORE,
      // the majors — what actually moves a home offer
      { key: "yearBuilt", label: "Year built", type: "text" },
      { key: "sqftBedsBaths", label: "Sqft / beds / baths", type: "text" },
      { key: "roof", label: "Roof — age & condition", type: "text" },
      { key: "hvac", label: "HVAC — age, does it work?", type: "text" },
      { key: "waterHeater", label: "Water heater — age & type", type: "text" },
      { key: "foundation", label: "Foundation issues? (cracks, settling)", type: "text" },
      { key: "plumbingElectric", label: "Plumbing / electrical — updated or original?", type: "text" },
      { key: "kitchenBaths", label: "Kitchen & baths — last updated?", type: "text" },
      { key: "repairs", label: "What repairs would it need to sell retail?", type: "textarea", hint: "Their words — then your $ guess" },
      { key: "tenantLease", label: "If tenant: rent, lease end, paying?", type: "text" },
      { key: "condition", label: "Overall condition", type: "select", options: ["Move-in ready", "Light cosmetic", "Full cosmetic", "Heavy rehab", "Teardown"] },
    ],
  },
  {
    key: "land", name: "Land Details", emoji: "🏞",
    fields: [
      ...CORE,
      // 🎯 One acres field only (Jon 2026-10-26: "we only need acres" — dropped the duplicate
      // "Lot size"). This is the buy-box number the deal auto-marries to on the Smart Match.
      { key: "acreage", label: "Acres", type: "text", hint: "e.g. 2.5 — the single most-asked buy-box number" },
      { key: "legalAccess", label: "Legal / road access", type: "select", options: ["Paved road frontage", "Dirt / gravel road", "Easement access", "⚠️ Landlocked — NO legal access", "Unknown"] },
      { key: "easements", label: "Easements?", type: "select", options: ["None known", "Utility easement", "Access easement", "Other — see notes"] },
      { key: "topography", label: "Topography", type: "select", options: ["Flat / level", "Gentle slope", "Steep / hilly", "Mixed", "Unknown"] },
      { key: "zoning", label: "Zoned for?", type: "text" },
      { key: "floodZone", label: "Flood zone?", type: "select", options: ["No / Zone X", "Partial", "Yes — in a flood zone", "Unknown"] },
      { key: "wetlands", label: "Wetlands?", type: "select", options: ["None", "Partial", "Significant", "Unknown"] },
      { key: "hazard", label: "Other hazards? (fire, etc.)", type: "text" },
      // HOA/POA grouped with the other restrictions (flood/wetlands/hazard) so it's
      // asked BEFORE the "what can you do with it" block — matches the call script (Jon 2026-11-09).
      { key: "hoa", label: "HOA/POA restrictions?", type: "text" },
      { key: "build", label: "Can you build? Min/max size?", type: "text" },
      { key: "rv", label: "RV parking? Duration?", type: "text" },
      { key: "camp", label: "Camping? Duration?", type: "text" },
      { key: "str", label: "STR / AirBnB allowed?", type: "text" },
      { key: "develop", label: "What can be developed?", type: "text" },
      // 🏞 Utilities → sell-point features → catch-all, in that order to match the script.
      { key: "utilities", label: "Utilities & access", type: "checks", options: ["Street/road access", "City water", "Well", "City electric", "Utility lines nearby", "City sewage", "Septic", "No water", "No sewage", "No electric", "Near water/lake", "Near hiking/rec", "Near RVs/houses"] },
      // Buyer sell-points (Jon 2026-10-20) — checked uniformly so the dispo team can find
      // e.g. "waterfront" fast (search picks these up; one-click filter-ready).
      { key: "features", label: "Land features (buyer sell-points)", type: "checks", options: LAND_FEATURES },
      { key: "special", label: "Anything special about the land?", type: "textarea" },
    ],
  },
  {
    key: "financial", name: "Financials & Offer", emoji: "💰",
    fields: [
      { key: "owed", label: "Amount owed / mortgage balance $", type: "text" },
      { key: "liens", label: "Liens / back taxes?", type: "text" },
      { key: "payment", label: "Monthly payment (PITI) $", type: "text" },
      { key: "behind", label: "Behind on payments?", type: "select", options: ["No", "Yes — under 3 months", "Yes — 3+ months", "In foreclosure"] },
      { key: "creativeTerms", label: "Creative terms they'd take", type: "textarea", hint: "Price if we pay over time? Down payment needed? Monthly?" },
      { key: "bottomLine", label: "Bottom-line cash number $", type: "text" },
      // offer outcome (Jon 2026-10-08): track what WE offered vs what the seller
      // said — powers the negotiation playbook + accepted-vs-offered view.
      { key: "ourOffer", label: "Our offer $", type: "text", hint: "What we actually offered (from the underwriting above)" },
      { key: "sellerResponse", label: "Seller response to our offer", type: "select", options: ["— not offered yet", "✅ Accepted", "🔁 Countered", "❌ Rejected", "🤔 Thinking about it"] },
      { key: "sellerNumber", label: "Seller's counter / accepted $", type: "text" },
      { key: "confidence", label: "Deal confidence", type: "select", options: ["🔥 Hot — ready now", "Warm — needs the right number", "Cold — long nurture"] },
    ],
  },
  // 📝 Closing & Escrow (Jon 2026-10-28) — the escrow/title tracker + closing checklist,
  // (land financial variant defined below — swapped in for land leads)
  // mirroring the "Closing Details" the team keeps in GHL. Shows on every seller/deal lead
  // (quick-view + full page) and saves to formData.closing like any other form, so it's
  // synced everywhere. Checklist is a multi-check so progress is visible at a glance.
  {
    key: "closing", name: "Closing & Escrow", emoji: "📝",
    fields: [
      { key: "checklist", label: "✅ Closing checklist", type: "checks", options: [
        "Contracts saved to Drive", "Preliminary escrow started", "Buyer contract signed",
        "Backup buyers identified", "Escrow opened", "Earnest money deposited",
        "Title clean & clear to close", "Closing docs signed", "Confirmed closing 2 days prior",
        "Closing day confirmed & recorded", "Wire / check / HUD received",
      ] },
      { key: "escrowFile", label: "🗂 Escrow file number", type: "text" },
      { key: "escrowDetails", label: "🏦 Escrow office — address, agent, phone, email, website", type: "textarea" },
      { key: "titleFile", label: "🗂 Title file number", type: "text" },
      { key: "titleDetails", label: "📜 Title office — address, agent, phone, email, website", type: "textarea" },
      { key: "closingDate", label: "📅 Escrow closing date", type: "text", hint: "YYYY-MM-DD" },
      { key: "problems", label: "⚠️ Title or closing problems?", type: "textarea", sensitive: true },
    ],
  },
];

// 💰🏞 LAND Financials & Offer (Jon 2026-11-03). Land deals skip the whole underwriting
// calculator — the real play is faster: read the SOLD comps (range / high / low /
// waterfront vs not) + what's LISTED right now, offer CASH well below the solds, and if
// that's a no, pivot to NOVATION and list near what competitors are listed at. Same form
// KEY ("financial") so no data is lost or duplicated — only the fields shown change for a
// land lead, and shared keys (liens, ourOffer, sellerResponse, sellerNumber, confidence)
// carry any existing answers straight over.
export const LAND_FINANCIAL_FIELDS: FormField[] = [
  { key: "liens", label: "Liens / back taxes? $", type: "money", hint: "Seller usually pays these off at closing" },
  // ── Comps: what SOLD and what's LISTED (the only research we do on land) ──
  // ① ONE sold range, always $low – $high (Jon 2026-11-04). Keeps the old compLow/compHigh keys.
  { key: "compSold", label: "① Comparable SOLD range (low → high) $", type: "moneyrange", keyLow: "compLow", keyHigh: "compHigh", hint: "The cheapest and the top similar lots that SOLD nearby — comp against the SAME kind (waterfront vs not)", sensitive: true },
  { key: "waterfront", label: "Is this lot waterfront?", type: "select", options: ["Not waterfront", "🌊 Waterfront"], sensitive: true },
  { key: "listedNow", label: "② On the market NOW — competitor list prices $", type: "money", hint: "Roughly what comparable lots are LISTED for now — this sets the novation list price", sensitive: true },
  { key: "listingLink", label: "Listing link", type: "text", hint: "Paste the Zillow/Redfin/LandWatch listing(s) you're pricing against", sensitive: true },
  { key: "compNotes", label: "Comps source notes", type: "textarea", hint: "Zillow/Redfin SOLD → Lots/Land search, or paste the comps you pulled", sensitive: true },
  // ── Step 1: CASH offer, well below the solds (auto-suggested at 40% below the LOW sold) ──
  { key: "ourOffer", label: "🅐 CASH offer $ (we suggest 40% below the low sold)", type: "money", hint: "Lead low — cash, we cover closing, no commissions", sensitive: true },
  { key: "sellerResponse", label: "Seller response to cash", type: "select", options: ["— not offered yet", "✅ Accepted", "🔁 Countered", "❌ Rejected", "🤔 Thinking about it"], sensitive: true },
  // ── Step 2: NOVATION fallback — list near competitors (−10% off the top), keep a set spread ──
  { key: "novationList", label: "🅑 NOVATION list price $ (≈ competitor listings)", type: "money", hint: "If cash is a no — list near the 'on the market now' prices. We auto-take 10% off for agent + escrow.", sensitive: true },
  { key: "novSpread", label: "Spread we want to keep (novation) $", type: "money", hint: "Our profit target. Blank = $15,000. The calculator backs into the seller offer from this.", sensitive: true },
  { key: "novationResponse", label: "Seller response to novation", type: "select", options: ["— not offered yet", "✅ On board", "🤔 Thinking about it", "❌ No"], sensitive: true },
  { key: "sellerNumber", label: "Seller's number — counter / will take $", type: "money", sensitive: true },
  { key: "confidence", label: "Deal confidence", type: "select", options: ["🔥 Hot — ready now", "Warm — needs the right number", "Cold — long nurture"], sensitive: true },
];

// 🏗/🧑‍💼 Dispo buyer-NETWORK forms (Jon 2026-10-20). Developers + buyer agents are
// NOT sellers — their lead cards ask buy-box / relationship questions, never the
// seller discovery above. Answers save to the opp's formData like any CRM form.
export const DISPO_DEV_FORM: CrmForm = {
  key: "dev_buybox", name: "Developer Buy-Box", emoji: "🏗",
  fields: [
    { key: "relationship", label: "Relationship status", type: "select", options: ["New — not contacted", "Researching them", "Reached out", "Following up", "Vetted — good buyer", "Not a fit"] },
    { key: "buyCounties", label: "Counties / areas they buy", type: "textarea", hint: "The goldmine — where do they actually buy? One per line." },
    { key: "landTypes", label: "What land do they buy?", type: "checks", options: ["Infill lots", "Acreage / rural", "Subdividable", "Entitled / paper lots", "Teardown", "Waterfront", "Agricultural", "Recreational"] },
    { key: "lotSize", label: "Lot size range (acres)", type: "text", hint: "e.g. 0.25–5 ac" },
    { key: "priceRange", label: "Price range per deal $", type: "text", hint: "e.g. $50k–$500k" },
    { key: "closeSpeed", label: "How fast can they close?", type: "select", options: ["Cash — under 14 days", "15–30 days", "30–60 days", "Needs financing / longer"] },
    { key: "volume", label: "Deals / lots per year", type: "text" },
    { key: "requirements", label: "Utilities / zoning requirements", type: "text" },
    { key: "dealBreakers", label: "Deal breakers", type: "textarea", hint: "wetlands, no access, power lines…" },
    { key: "decisionMaker", label: "Who's the decision maker?", type: "text" },
    { key: "proofOfFunds", label: "Proof of funds?", type: "select", options: ["Yes — verified", "Claimed, not verified", "No / unknown"] },
  ],
};
export const DISPO_AGENT_FORM: CrmForm = {
  key: "agent_profile", name: "Buyer-Agent Profile", emoji: "🧑‍💼",
  fields: [
    { key: "relationship", label: "Relationship status", type: "select", options: ["New — not contacted", "Reached out", "Following up", "Active partner", "Not a fit"] },
    { key: "brokerage", label: "Brokerage / company", type: "text" },
    { key: "areas", label: "Areas they cover", type: "textarea", hint: "Counties / cities they list + sell in" },
    { key: "buyerTypes", label: "Buyers they represent", type: "text", hint: "builders, developers, investors, funds…" },
    { key: "representsDevs", label: "Developers they represent", type: "textarea", hint: "The specific builders/developers they bring to deals + that buyer's buy box — one per line" },
    { key: "priceRange", label: "Price range their buyers want $", type: "text" },
    { key: "bestContact", label: "Best way to reach them", type: "select", options: ["Call", "Text", "Email"] },
    { key: "sendsDeals", label: "Will they bring buyers to our deals?", type: "select", options: ["Yes — actively", "Maybe", "Not yet"] },
    { key: "notes", label: "Notes", type: "textarea" },
  ],
};
export const DISPO_DEV_FORMS: CrmForm[] = [DISPO_DEV_FORM];
export const DISPO_AGENT_FORMS: CrmForm[] = [DISPO_AGENT_FORM];

// 🧩 The ONE rule for which discovery forms a lead shows — driven by its PIPELINE
// (= lead type), so buyer agents + developers get buyer questions and sellers get
// seller questions, never seller-default-for-everyone (Jon 2026-10-20). Used by
// both the full lead page and the quick-view so they always match.
export function formsForPipeline(pipeline: string | null | undefined, kind?: "land" | "home" | ""): CrmForm[] {
  // Buyer-network leads (developers / agents) use their own forms — matched by
  // pattern so a rename/emoji can't misfire (Jon 2026-10-24).
  if (isDevNetworkName(pipeline)) return DISPO_DEV_FORMS;
  if (isAgentNetworkName(pipeline)) return DISPO_AGENT_FORMS;
  // Every other (seller / deal) lead ALWAYS shows both Home AND Land Details —
  // never hide one (Jon 2026-10-24: "leave it there all the time so the land
  // details don't disappear when a lead moves to dispo").
  // 🏞 Land leads get the faster comps→cash→novation Financials & Offer (Jon 2026-11-03);
  // the form KEY stays "financial" so the tab + saved data are unchanged — only the
  // fields swap. A lead is "land" when its filled details say so (kind) OR it's in a land
  // pipeline and the home details don't clearly dominate — so a fresh land lead shows the
  // land layout right away. Home leads keep the standard mortgage/underwriting financial.
  if (isLandFinancial(pipeline, kind)) return CRM_FORMS.map((f) => f.key === "financial" ? { ...f, fields: LAND_FINANCIAL_FIELDS } : f);
  return CRM_FORMS;
}

/** Does this lead use the LAND Financials & Offer (comps→cash→novation) instead of the
 *  home mortgage/underwriting one? True when the filled details say land, OR it's a land
 *  pipeline and the home details don't clearly dominate. One source of truth so the form
 *  fields and the on-screen offer block always agree (Jon 2026-11-03). */
export function isLandFinancial(pipeline: string | null | undefined, kind?: "land" | "home" | ""): boolean {
  return kind === "land" || (kind !== "home" && /\bland\b/i.test(pipeline ?? ""));
}

// 🛠 Custom fields Jon adds on /admin/form-builder (Jon 2026-10-27: "edit home/land
// details, add columns, dropdowns, emojis"). Stored as a client-safe map {formKey:
// FormField[]} and APPENDED to the base form — purely additive, so an empty/broken
// store leaves the daily forms exactly as they are. Keys are prefixed "cf_".
export type CustomFieldMap = Record<string, FormField[]>;

export function applyCustomFields(forms: CrmForm[], custom?: CustomFieldMap | null): CrmForm[] {
  if (!custom) return forms;
  return forms.map((f) => {
    const extra = Array.isArray(custom[f.key]) ? custom[f.key] : [];
    return extra.length ? { ...f, fields: [...f.fields, ...extra] } : f;
  });
}

// 🏷 Field OVERRIDES (Jon 2026-10-29: "let me change the wording / hide a field I don't use").
// Per built-in field: a new label and/or hidden flag. Stored as {formKey: {fieldKey: {...}}}
// in Resource "__crm_field_overrides__" (no migration). Applied AFTER the base fields so a
// rename/hide never breaks saved answers (the field KEY — where data lives — never changes).
export type FieldOverride = { label?: string; hidden?: boolean };
export type FieldOverrideMap = Record<string, Record<string, FieldOverride>>;

export function applyFieldOverrides(forms: CrmForm[], overrides?: FieldOverrideMap | null): CrmForm[] {
  if (!overrides) return forms;
  return forms.map((f) => {
    const ov = overrides[f.key];
    if (!ov) return f;
    const fields = f.fields
      .filter((fld) => !ov[fld.key]?.hidden)
      .map((fld) => { const o = ov[fld.key]; return o?.label ? { ...fld, label: o.label } : fld; });
    return { ...f, fields };
  });
}

/** Build a lead's forms with BOTH custom fields appended and built-in overrides applied. */
export function buildForms(pipeline: string | null | undefined, custom?: CustomFieldMap | null, overrides?: FieldOverrideMap | null, kind?: "land" | "home" | ""): CrmForm[] {
  return applyFieldOverrides(applyCustomFields(formsForPipeline(pipeline, kind), custom), overrides);
}

/** Normalize a raw custom-field record from the store into a valid FormField (or null). */
export function normalizeCustomField(raw: unknown): FormField | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  const label = String(r.label ?? "").trim().slice(0, 80);
  if (!label) return null;
  const key = String(r.key ?? "").trim() || `cf_${label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40)}_${Math.random().toString(36).slice(2, 6)}`;
  const type = r.type === "select" ? "select" : r.type === "textarea" ? "textarea" : "text";
  if (type === "select") {
    const options = Array.isArray(r.options) ? r.options.map((o) => String(o).trim()).filter(Boolean).slice(0, 40) : [];
    if (!options.length) return null;
    return { key, label, type: "select", options };
  }
  return { key, label, type };
}
