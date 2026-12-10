# Google Ads spend source: proposal (hub-analytics inbox 011, section 4)

Dec 7 2026. Proposal only. Nothing in this file is built: no import code, no route, no cron line, no env change. The Ads page's Google rows read "spend not imported" until a source is ruled and built.

**Accounts (from the coordinator's inbox 010):**
- Google Ads NP 936-419-9090, linked to GA4 property 549915124.
- Google Ads WNW 503-993-2468, linked to GA4 property 567629672.

**What the Hub has today:**
- **Storage:** ad_spend_daily, keyed (org_id, platform, date, ad_id). Its other columns are campaign_name, adset_name, ad_name, spend, impressions, clicks, link_clicks and so on. The Meta import writes platform 'meta', and every read on the Ads page filters on platform 'meta', so a 'google' row never mixes into the Meta tables.
- **The WNW problem:** WNW contacts and pipeline live in the Neuro Progeny org. org_id alone cannot keep NP and WNW Google spend apart.

All facts below were read on Google's own pages on Dec 7 2026. The URLs are given with each option.

## Option 1: GA4 Data API, with a service account as Viewer on both properties

**What it offers**
- **Metrics:** advertiserAdCost, advertiserAdClicks and advertiserAdImpressions. The cost metric "Includes costs from linked integrations like linked Google Ads accounts".
- **Dimensions:** sessionGoogleAdsCampaignName, sessionGoogleAdsAdGroupName, sessionGoogleAdsKeyword, plus CustomerId and the ids, by date.
- **Source:** https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema

**Limits**
- **Cost by keyword is not confirmed.** The schema does not say cost combines with the keyword dimension. Google says Ads integration data "can't be broken down by a dimension like Event name", and that some combinations "can't be queried together" (https://support.google.com/analytics/answer/11608978). The GA4 Google Ads campaigns report shows cost next to keyword (https://support.google.com/analytics/answer/14617038). The exact request would have to pass properties.checkCompatibility before any build (https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/checkCompatibility).
- **Only for linked accounts:** cost is "Populated automatically when you link Google Ads and Analytics", and needs auto-tagging. Data shows within 48 hours of linking (https://support.google.com/analytics/answer/9379420).
- **Freshness:** about 12 hours for daily data on a standard property, but "Data processing can take 24-48 hours", so the last 2 to 3 days must be re-pulled (https://support.google.com/analytics/answer/11198161).
- **Sampling and thresholding:** responses can be sampled, thresholded or folded into an "(other)" row. The import would have to check samplingMetadatas, subjectToThresholding and dataLossFromOtherRow (https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/ResponseMetaData, https://support.google.com/analytics/answer/9383630).
- **Quotas:** 200,000 core tokens a day per property, far above two daily pulls (https://developers.google.com/analytics/devguides/reporting/data/v1/quotas).

**Who does what**
- **Set up by hand:** confirm both links and auto-tagging, then add one service account as Viewer on both properties.
- **Env names:** GA4_SERVICE_ACCOUNT_JSON, GA4_PROPERTY_ID_NP, GA4_PROPERTY_ID_WNW.
- **Fit to ad_spend_daily:**
  - platform 'google'. ad_id is a keyword key built from the ids, campaign_name and adset_name are the ad group, and ad_name is the keyword.
  - NP and WNW stay apart by property, so the account goes into the key (see the fit section below).

## Option 2: Google Ads API, with a service account and Explorer access

**Access and authentication**
- **No developer token any more:** "Developer tokens were sunset on September 9, 2026, and API access levels are now managed per Google Cloud project" (https://developers.google.com/google-ads/api/docs/api-policy/developer-token).
- **Explorer access:** applied for in the Cloud console, with "automated review and approval in most cases". It allows 2,880 operations a day against production accounts, which is plenty for one daily read of two accounts. Basic needs brand verification, and Standard a review of about 10 business days; neither is needed (https://developers.google.com/google-ads/api/docs/api-policy/access-levels).
- **Authentication:** a service account is Google's recommendation for accounts you already access. An Ads admin adds the service account's email as a user on each account, with no domain-wide delegation (https://developers.google.com/google-ads/api/docs/oauth/overview, https://developers.google.com/google-ads/api/docs/oauth/service-accounts).
- **Manager account:** reaching both through a manager account needs the login-customer-id header (https://developers.google.com/google-ads/api/docs/concepts/call-structure).

**The report**
- **Query:** GAQL on keyword_view, by segments.date, with metrics.cost_micros, impressions and clicks (https://developers.google.com/google-ads/api/fields/v22/keyword_view, https://developers.google.com/google-ads/api/docs/query/cookbook).
- **Call:** run through SearchStream (https://developers.google.com/google-ads/api/docs/reporting/overview).
- **Example:** `SELECT segments.date, campaign.id, campaign.name, ad_group.id, ad_group.name, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, metrics.cost_micros, metrics.impressions, metrics.clicks FROM keyword_view WHERE segments.date DURING LAST_7_DAYS`
- **Units:** cost_micros is millionths of the account currency.
- **Gap:** campaigns without keywords (Performance Max, Display) need a second query at campaign or ad group level.

**Who does what**
- **Set up by hand:** a Cloud project with the Google Ads API enabled and Explorer applied for, a service account, and that service account added as a user on 936-419-9090 and 503-993-2468 (or on a manager account above them).
- **Env names:** GOOGLE_ADS_SERVICE_ACCOUNT_JSON, GOOGLE_ADS_CUSTOMER_ID_NP, GOOGLE_ADS_CUSTOMER_ID_WNW, and GOOGLE_ADS_LOGIN_CUSTOMER_ID only with a manager account.
- **Fit to ad_spend_daily:** as for option 1, with the customer id in the key.
- **What breaks it:** the service account being removed from an account, or the Cloud project's access level changing.

## Option 3: a Google Ads script, or a scheduled report

**A Google Ads script, one per account or one on a manager account**
- **How it works:** it runs AdsApp.search with the same GAQL, on a schedule as often as hourly, and either writes to a Sheet or POSTs the rows to a Hub endpoint through UrlFetchApp (https://developers.google.com/google-ads/scripts/docs/start, https://developers.google.com/google-ads/scripts/docs/features/reports).
- **Limits:** 30 minutes per run (https://developers.google.com/google-ads/scripts/docs/limits).
- **Set up by hand:** a person pastes and authorizes the script in each account (https://support.google.com/google-ads/answer/188712).
- **Env names:** a new inbound Hub endpoint guarded by GOOGLE_ADS_SCRIPT_INGEST_SECRET. That secret would also live inside the script, in Google's UI.
- **What breaks it:** the authorizing person losing access, the script being edited, and the secret rotating on one side only.

**A scheduled report or the Sheets add-on**
- **What it is:** the report is a daily email of CSV or Sheets (https://support.google.com/google-ads/answer/2404176). The add-on is US English only and runs as its creator (https://support.google.com/google-ads/answer/9000139).
- **Why not:** getting it into the Hub needs a Sheets reader or email parsing, which is fragile.

## Fit to ad_spend_daily, and NP against WNW

- **No migration needed:**
  - Write platform 'google', with ad_id `<customer id>:<ad group id>:<criterion id>`.
  - campaign_name and adset_name hold the campaign and the ad group, and ad_name holds the keyword text.
  - spend is cost_micros divided by 1,000,000, and impressions and clicks are as reported.
- **How NP and WNW stay apart:** the customer id is in the key, and a small map from customer id to brand (NP or WNW) sits in a setting.
- **A cleaner alternative (a migration):** an account_id column on ad_spend_daily, so a WNW view can filter on it directly. That is a separate ruling for the Hub chat. This proposal works without it.
- **Matching the Hub's rows:** the Ads page's Google keyword rows come from utm_term on the first touch. Matching spend to them needs the keyword text to equal utm_term, so the Google Ads final URL suffix should carry utm_term={keyword} (with {keyword} being Google's ValueTrack parameter).

## Recommendation

Use the Google Ads API with one service account added as a user on both Google Ads accounts, with Explorer access on its Cloud project and no developer token, now sunset. It gives exact daily cost by keyword and by account, and the import can mirror the Meta one into ad_spend_daily under platform 'google' with no migration.
