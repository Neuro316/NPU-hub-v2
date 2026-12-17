// src/lib/marketing/contact-country.ts
// Pure (no imports, no database). Whether the Hub treats a contact as inside the US, for the email consent rule
// (hub-campaigns inbox 031, Shane Dec 17 2026 about 3:45 PM CST): a US contact may be emailed unless they opted out
// (the Dec 16 ruling, inbox 025); a contact outside the US must opt in first (CASL, GDPR).
//
// contacts has no country column, so this reads what the Hub does hold: address_state, address_city, address_zip,
// phone, timezone and the email's country domain. Evidence that a contact is OUTSIDE the US always wins over evidence
// that they are inside: a contact with a Texas state and a +44 phone is treated as non-US, because the cost of a wrong
// "non-US" is one email not sent and the cost of a wrong "US" is an unsolicited email abroad.
//
// Three answers: 'us', 'non_us', 'unknown' (no usable signal). What to do with 'unknown' is Shane's ruling, not
// this file's: it is the one constant UNKNOWN_COUNTRY_TREATED_AS_US below, set to the recommendation in the report
// and changed in that one line when he rules.

export type Country = 'us' | 'non_us' | 'unknown'
export interface CountryInput {
  address_state?: string | null; address_city?: string | null; address_zip?: string | null
  phone?: string | null; timezone?: string | null; email?: string | null
}
export interface CountryResult { country: Country; signals: string[] }

/** Shane's ruling pending (inbox 031 question). true = a contact with no usable location signal is emailed on the
 *  opt-out basis like a US contact; false = they must opt in like a non-US contact. */
export const UNKNOWN_COUNTRY_TREATED_AS_US = true

const US_STATES = new Set(['AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
  'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT',
  'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'PR', 'GU', 'VI', 'AS', 'MP'])
const US_STATE_NAMES = new Set(['alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut', 'delaware', 'district of columbia',
  'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa', 'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts',
  'michigan', 'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire', 'new jersey', 'new mexico', 'new york',
  'north carolina', 'north dakota', 'ohio', 'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota', 'tennessee',
  'texas', 'utah', 'vermont', 'virginia', 'washington', 'west virginia', 'wisconsin', 'wyoming', 'puerto rico', 'guam', 'us virgin islands'])
const US_NAMES = new Set(['us', 'usa', 'u.s.', 'u.s.a.', 'united states', 'united states of america', 'america'])
// none of these two-letter codes is a US state code
const CA_PROVINCES = new Set(['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT'])
const CA_PROVINCE_NAMES = new Set(['alberta', 'british columbia', 'manitoba', 'new brunswick', 'newfoundland and labrador', 'newfoundland', 'nova scotia',
  'northwest territories', 'nunavut', 'ontario', 'prince edward island', 'quebec', 'québec', 'saskatchewan', 'yukon'])
const OTHER_COUNTRY_NAMES = new Set(['canada', 'united kingdom', 'uk', 'u.k.', 'great britain', 'england', 'scotland', 'wales', 'northern ireland', 'ireland',
  'australia', 'new zealand', 'germany', 'france', 'spain', 'italy', 'portugal', 'netherlands', 'holland', 'belgium', 'switzerland', 'austria', 'sweden',
  'norway', 'denmark', 'finland', 'poland', 'greece', 'czechia', 'czech republic', 'hungary', 'romania', 'bulgaria', 'croatia', 'luxembourg', 'estonia',
  'latvia', 'lithuania', 'slovenia', 'slovakia', 'malta', 'cyprus', 'iceland', 'mexico', 'brazil', 'argentina', 'chile', 'colombia', 'peru', 'costa rica',
  'jamaica', 'bahamas', 'barbados', 'india', 'pakistan', 'china', 'japan', 'south korea', 'korea', 'singapore', 'hong kong', 'philippines', 'thailand',
  'vietnam', 'indonesia', 'malaysia', 'israel', 'united arab emirates', 'uae', 'saudi arabia', 'turkey', 'south africa', 'nigeria', 'kenya', 'egypt'])
// Canadian area codes (CASL applies) and Caribbean NANP codes: +1 numbers that are not the US
const NANP_NON_US = new Set(['204', '226', '236', '249', '250', '257', '263', '289', '306', '343', '354', '365', '367', '368', '382', '403', '416', '418',
  '431', '437', '438', '450', '468', '474', '506', '514', '519', '548', '579', '581', '584', '587', '604', '613', '639', '647', '672', '683', '705', '709',
  '742', '753', '778', '780', '782', '807', '819', '825', '867', '873', '902', '905',
  '242', '246', '264', '268', '284', '345', '441', '473', '649', '664', '721', '758', '767', '784', '809', '829', '849', '868', '869', '876'])
const NATIONAL_TLDS = new Set(['ca', 'uk', 'ie', 'au', 'nz', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'be', 'ch', 'at', 'se', 'no', 'dk', 'fi', 'pl', 'gr', 'cz',
  'hu', 'ro', 'bg', 'hr', 'lu', 'ee', 'lv', 'lt', 'si', 'sk', 'mt', 'cy', 'is', 'mx', 'br', 'ar', 'cl', 'co.uk', 'com.au', 'com.br', 'com.mx', 'in',
  'jp', 'kr', 'sg', 'hk', 'ph', 'th', 'vn', 'id', 'my', 'il', 'ae', 'sa', 'tr', 'za', 'ng', 'ke', 'eg', 'cn', 'pk'])
const US_ZONES = /^(America\/(New_York|Chicago|Denver|Los_Angeles|Phoenix|Anchorage|Boise|Detroit|Juneau|Adak|Menominee|Sitka|Yakutat|Nome|Metlakatla|Indiana\/.+|Kentucky\/.+|North_Dakota\/.+)|Pacific\/Honolulu|US\/.+)$/

const tokens = (s: string): string[] => s.split(/[,;\/|\n]+/).map((t) => t.trim()).filter(Boolean)

export function classifyCountry(c: CountryInput): CountryResult {
  const non: string[] = [], us: string[] = []

  // address_state is a free text field (the import maps a 'State / Country' column onto it), so it can hold a state, a province or a country
  for (const raw of [...tokens(String(c.address_state ?? '')), ...tokens(String(c.address_city ?? ''))]) {
    const low = raw.toLowerCase().replace(/\s+/g, ' '), up = raw.toUpperCase().replace(/\./g, '')
    if (OTHER_COUNTRY_NAMES.has(low)) non.push(`country_name:${low}`)
    else if (CA_PROVINCE_NAMES.has(low) || (raw === raw.toUpperCase() && CA_PROVINCES.has(up))) non.push(`province:${low}`)
    else if (US_NAMES.has(low)) us.push('country_name:us')
    else if (US_STATE_NAMES.has(low) || (raw.length === 2 && US_STATES.has(up))) us.push(`state:${low}`)
  }

  const zip = String(c.address_zip ?? '').trim()
  if (zip) {
    if (/^\d{5}(-\d{4})?$/.test(zip)) us.push('zip:us_format')
    else if (/[A-Za-z]/.test(zip)) non.push('zip:letters') // US ZIP codes are digits only; Canadian and UK postcodes carry letters
  }

  const digits = String(c.phone ?? '').replace(/\D/g, '')
  if (digits) {
    const plus = String(c.phone ?? '').trim().startsWith('+')
    if (plus && !digits.startsWith('1')) non.push('phone:country_code')
    else if ((plus && digits.length === 11) || (!plus && (digits.length === 10 || (digits.length === 11 && digits.startsWith('1'))))) {
      const area = digits.length === 11 ? digits.slice(1, 4) : digits.slice(0, 3)
      if (NANP_NON_US.has(area)) non.push(`phone:area_${area}`)
      else us.push('phone:us_area')
    }
  }

  const tz = String(c.timezone ?? '').trim()
  if (/^[A-Za-z_]+\/[A-Za-z_\/+-]+$/.test(tz)) { if (US_ZONES.test(tz)) us.push('timezone:us'); else non.push(`timezone:${tz}`) }

  const host = String(c.email ?? '').trim().toLowerCase().split('@')[1] ?? ''
  const tld2 = host.split('.').slice(-2).join('.'), tld1 = host.split('.').pop() ?? ''
  if (host && (NATIONAL_TLDS.has(tld2) || NATIONAL_TLDS.has(tld1))) non.push(`email_domain:${NATIONAL_TLDS.has(tld2) ? tld2 : tld1}`)

  if (non.length) return { country: 'non_us', signals: non }
  if (us.length) return { country: 'us', signals: us }
  return { country: 'unknown', signals: [] }
}

/** True when the contact gets the US rule (email allowed unless they opted out). */
export function usesOptOutRule(r: CountryResult): boolean {
  return r.country === 'us' || (r.country === 'unknown' && UNKNOWN_COUNTRY_TREATED_AS_US)
}

/** The contacts columns classifyCountry reads. */
export const COUNTRY_COLUMNS = 'email, phone, address_state, address_city, address_zip, timezone'
