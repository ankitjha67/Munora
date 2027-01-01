import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { resetStorage } from './setup'
import { MF_GATE, clearMfCaches } from '../src/lib/mf'
import type { MfScheme } from '../src/lib/mf'
import {
  AI_UNREADABLE,
  enrichAlternatives,
  estimateOverlap,
  normalizeAiOverlap,
  overlapAiPrompt,
  overlapInsights,
  overlapLabel,
  overlapPairs,
  redundancyNote,
  shortName,
  toOverlapFund,
} from '../src/lib/mfOverlap'
import type { OverlapFund } from '../src/lib/mfOverlap'

// The lookups at the end of this file are about which scheme is picked, not about pacing.
MF_GATE.perSecond = 10_000
MF_GATE.burst = 10_000
MF_GATE.refusalPauseMs = 1

// Names, fund houses and categories are real rows from api.mfapi.in/mf/latest (2026-12-31).
const fund = (code: number, name: string, category: string, house = 'Test Mutual Fund') => {
  const scheme: MfScheme = {
    meta: { fund_house: house, scheme_type: 'Open Ended Schemes', scheme_category: category, scheme_code: code, scheme_name: name },
    navs: [
      { date: '2025-12-24', nav: 10 },
      { date: '2026-12-24', nav: 11 },
    ],
  }
  return toOverlapFund(scheme)
}

// The two wordings the feed uses for each of the wrapper categories.
const IDX = 'Other Scheme - Index Funds'
const IDX_NEW = 'Index Funds - Equity Funds'
const ETF = 'Other Scheme - Other  ETFs'
const ETF_ABROAD = 'Exchange Traded Funds (ETFs) - ETFs investing overseas'
const EQ_ETF = 'Exchange Traded Funds (ETFs) - Equity ETF'
const FOF = 'Other Scheme - FoF Domestic'
const FOF_NEW = 'Fund of Funds Scheme (Domestic) - Fund of Funds Scheme (Domestic)'
const FOF_ABROAD = 'Other Scheme - FoF Overseas'

const TAURUS_50 = fund(118881, 'Taurus Nifty 50 Index Fund - Direct Plan - Growth', IDX)
const UTI_50 = fund(120716, 'UTI Nifty 50 Index Fund - Direct Plan - Growth', IDX)
const MOTILAL_500 = fund(147625, 'Motilal Oswal Nifty 500 Index Fund - Direct Plan - Growth', IDX)
const HDFC_GOLD_FOF = fund(119132, 'HDFC Gold ETF Fund of Fund - Direct Plan - Growth Option', FOF)
const SBI_GOLD = fund(119788, 'SBI GOLD FUND - Direct Plan - Growth', FOF)
const EDELWEISS_BOND = fund(148795, 'Edelweiss NIFTY PSU Bond Plus SDL Apr 2026 50:50 Index Fund - Direct Plan - Growth', IDX)

const SBI_NIFTY = fund(119827, 'SBI NIFTY INDEX FUND - Direct Plan - Growth', IDX)
const HDFC_50_EQUAL = fund(149107, 'HDFC NIFTY50 Equal Weight Index Fund - Direct Plan - Growth Option', IDX)
const DSP_50_EQUAL = fund(141877, 'DSP Nifty 50 Equal Weight Index Fund - Direct Plan - Growth', IDX)
const NIPPON_50_VALUE = fund(148721, 'Nippon India Nifty 50 Value 20 Index Fund - Direct Plan - Growth Option', IDX)
const UTI_500_VALUE = fund(151739, 'UTI Nifty 500 Value 50 Index Fund - Direct Plan - Growth', IDX_NEW)
const UTI_NEXT_50 = fund(143341, 'UTI - Nifty Next 50 Index Fund - Direct Plan - Growth', IDX_NEW)
const BANDHAN_100 = fund(149832, 'BANDHAN NIFTY 100 INDEX FUND - Direct Plan - Growth', IDX)
const HDFC_SENSEX = fund(119065, 'HDFC BSE Sensex Index Fund - Direct Plan - Growth Option', IDX)
const DSP_SENSEX_NEXT_30 = fund(153219, 'DSP BSE SENSEX Next 30 Index Fund - Direct Plan - Growth', IDX)
const ABSL_MIDCAP_150 = fund(148807, 'Aditya Birla Sun Life Nifty Midcap 150 Index Fund - Direct Plan - GROWTH', IDX_NEW)
const AXIS_MIDCAP_50 = fund(149936, 'Axis Nifty Midcap 50 Index Fund - Direct Plan - Growth Option', IDX_NEW)
const MOTILAL_SMALLCAP_250 = fund(147623, 'Motilal Oswal Nifty Smallcap 250 Index Fund - Direct Plan - Growth', IDX)
const MOTILAL_BANK = fund(147620, 'Motilal Oswal Nifty Bank Index Fund - Direct Plan - Growth', IDX)
const ICICI_BSE_500 = fund(143247, 'ICICI Prudential BSE 500 ETF', ETF)
const GROWW_TOTAL_MARKET = fund(152127, 'Groww Nifty Total Market Index Fund - Regular Plan - Growth', IDX_NEW)
const ZERODHA_LARGEMID = fund(152156, 'Zerodha CASE Nifty LargeMidcap 250 Index Fund - Direct Plan - Growth Option', IDX_NEW)
const EDELWEISS_LARGEMID = fund(149343, 'Edelweiss NIFTY Large Midcap 250 Index Fund - Direct Plan - Growth', IDX)
const KOTAK_MSCI = fund(153314, 'Kotak MSCI India ETF', ETF)

const KOTAK_PSU_BANK = fund(106929, 'Kotak Nifty PSU Bank ETF', EQ_ETF)
const NIPPON_PSU_BANK = fund(140089, 'Nippon India ETF Nifty PSU Bank BeES - Direct Plan', ETF)
const SBI_BSE_PSU_BANK = fund(153434, 'SBI BSE PSU BANK INDEX FUND - Regular Plan - Growth', IDX)
const ICICI_PRIVATE_BANK = fund(147530, 'ICICI Prudential Nifty Private Bank ETF', ETF)
const ICICI_AUTO = fund(149463, 'ICICI Prudential Nifty Auto ETF', ETF)
const AXIS_HEALTHCARE = fund(148934, 'Axis NIFTY Healthcare ETF', EQ_ETF)
const MOTILAL_BSE_HEALTHCARE = fund(150445, 'Motilal Oswal BSE Healthcare ETF', ETF)
const NIPPON_PHARMA = fund(149008, 'Nippon India Nifty Pharma ETF - Direct Plan', ETF)
const HDFC_MOMENTUM = fund(152430, 'HDFC NIFTY200 Momentum 30 Index Fund - Direct Plan - Growth Option', IDX)
const UTI_MOMENTUM = fund(148704, 'UTI Nifty 200 Momentum 30 Index Fund - Regular Plan - Growth', IDX_NEW)
const UTI_QUALITY = fund(152859, 'UTI Nifty 200 Quality 30 Index Fund - Direct Plan - Growth', IDX_NEW)
const CPSE = fund(140107, 'CPSE ETF - Direct Plan', ETF)
const BHARAT_22 = fund(141957, 'BHARAT 22 ETF - Regular Plan', ETF)

const FRANKLIN_LARGE = fund(118531, 'Franklin India Large Cap Fund - Direct Plan - Growth', 'Equity Scheme - Large Cap Fund')
const HDFC_MID = fund(118989, 'HDFC Mid Cap Fund - Direct Plan - Growth Option', 'Equity Scheme - Mid Cap Fund')
const NIPPON_SMALL = fund(118778, 'Nippon India Small Cap Fund - Direct Plan - Growth Option', 'Equity Scheme - Small Cap Fund')
const BANDHAN_FLEXI = fund(118424, 'BANDHAN Flexi Cap Fund - Direct Plan - Growth', 'Equity Scheme - Flexi Cap Fund')
const MIRAE_LARGEMID = fund(118834, 'Mirae Asset Large & Midcap Fund - Direct Plan - Growth', 'Equity Schemes - Large & Mid Cap Fund')
const NIPPON_BANKING = fund(118589, 'Nippon India Banking & Financial Services Fund - Direct Plan - Growth Option', 'Equity Schemes - Sectoral Fund')

const ICICI_NASDAQ = fund(149219, 'ICICI Prudential NASDAQ 100 Index Fund - Direct Plan - Growth', IDX)
const INVESCO_NASDAQ = fund(149961, 'Invesco India - Invesco EQQQ Nasdaq-100 ETF Fund of Fund - Direct Plan - Growth', 'Overseas Fund of Funds - Fund of Funds investing overseas')
const MOTILAL_SP500 = fund(148381, 'Motilal Oswal S&P 500 Index Fund - Direct Plan - GROWTH', IDX)
const MIRAE_FANG = fund(148927, 'Mirae Asset NYSE FANG+ ETF', ETF_ABROAD)
// The feed files this fund of a foreign ETF with the domestic funds of funds.
const MIRAE_FANG_FOF = fund(148929, 'Mirae Asset NYSE FANG + ETF Fund of Fund - Regular Plan - Growth', FOF_NEW)
const MIRAE_HANG_SENG_TECH = fund(149379, 'Mirae Asset Hang Seng TECH ETF', ETF_ABROAD)

const NIPPON_SILVER_FOF = fund(149760, 'Nippon India Silver ETF FOF - Direct Plan - Growth Option', FOF)
const EDELWEISS_GOLD_SILVER = fund(150581, 'Edelweiss Gold and Silver ETF FOF - Direct Plan - Growth', FOF)
const MIRAE_GOLD_SILVER = fund(153812, 'Mirae Asset Gold Silver Passive FoF - Direct Plan - Growth', FOF_NEW)

/** Overlap is the same whichever fund is named first. */
function overlap(a: OverlapFund, b: OverlapFund): number {
  const score = estimateOverlap(a, b)
  assert.equal(estimateOverlap(b, a), score, `${a.name} and ${b.name}, the other way round`)
  return score
}

test('two funds on the same index are near-identical', () => {
  assert.equal(TAURUS_50.indexKey, 'nifty50')
  assert.equal(UTI_50.indexKey, 'nifty50')
  assert.equal(estimateOverlap(TAURUS_50, UTI_50), 0.97)
})

test('Nifty 500 is not mistaken for Nifty 50', () => {
  assert.equal(MOTILAL_500.indexKey, 'nifty500')
  assert.ok(estimateOverlap(MOTILAL_500, UTI_50) < 0.9, 'a Nifty 500 fund is not a copy of a Nifty 50 fund')
})

test('a gold fund of funds is a commodity holding, not an equity index fund', () => {
  assert.equal(HDFC_GOLD_FOF.assetClass, 'commodity')
  assert.equal(HDFC_GOLD_FOF.bucket, 'gold')
  assert.ok(estimateOverlap(HDFC_GOLD_FOF, SBI_GOLD) >= 0.8, 'two gold funds hold the same thing')
  assert.ok(estimateOverlap(HDFC_GOLD_FOF, TAURUS_50) <= 0.05, 'gold does not overlap with Nifty 50 shares')
})

test('a bond index fund is debt, whatever index family its name mentions', () => {
  assert.equal(EDELWEISS_BOND.assetClass, 'debt')
  assert.equal(EDELWEISS_BOND.indexKey, undefined)
  assert.ok(estimateOverlap(EDELWEISS_BOND, TAURUS_50) <= 0.05)
})

test('both of AMFI\'s category wordings resolve to the same asset class', () => {
  const cases: [category: string, name: string, assetClass: string, bucket?: string][] = [
    ['Equity Scheme - Mid Cap Fund', 'HDFC Mid Cap Fund - Direct Plan - Growth Option', 'equity', 'midcap'],
    ['Equity Schemes - Mid Cap Fund', 'Kotak Mid Cap Fund - Direct Plan - Growth', 'equity', 'midcap'],
    ['Equity Scheme - Large & Mid Cap Fund', 'Bandhan Large & Mid Cap Fund - Direct Plan - Growth', 'equity', 'largemid'],
    ['Equity Schemes - Large & Mid Cap Fund', 'Mirae Asset Large & Midcap Fund - Direct Plan - Growth', 'equity', 'largemid'],
    ['Equity Schemes - ELSS- Tax Saver Fund', 'Canara Robeco ELSS - Tax Saver Fund - Direct Plan - GROWTH OPTION', 'equity', 'elss'],
    ['Debt Scheme - Banking and PSU Fund', 'HDFC Banking and PSU Debt Fund - Direct Plan - Growth Option', 'debt', 'debt'],
    ['Income/Debt Oriented Schemes - Banking and PSU Debt Fund', 'ICICI Prudential Banking and PSU Debt Fund - Direct Plan - Growth', 'debt', 'debt'],
    ['Income/Debt Oriented Schemes - Sectoral Fund', 'DSP Financial Services Sectoral Debt Fund - Direct Plan - Growth', 'debt'],
    ['Income/Debt Oriented Schemes - Liquid Fund', 'DSP Liquid Fund - Direct Plan - Growth', 'debt', 'liquid'],
    ['Hybrid Scheme - Aggressive Hybrid Fund', 'DSP Aggressive Hybrid Fund - Direct Plan - Growth', 'hybrid', 'hybrid_agg'],
    ['Hybrid Schemes - Aggressive Hybrid Fund', 'HDFC Aggressive Hybrid Fund - Direct Plan - Growth Option', 'hybrid', 'hybrid_agg'],
    ['Index Funds - Equity Funds', 'Navi Nifty 50 Index Fund - Direct Plan - Growth', 'equity', 'index'],
    ['Index Funds - Debt Funds', 'Mirae Asset Nifty SDL Jun 2027 Index Fund - Direct Plan - Growth', 'debt'],
    ['Index Funds - Debt Funds', 'HSBC CRISIL IBX 50:50 Gilt Plus SDL Apr 2028 Index Fund - Direct Plan - Growth', 'debt'],
    ['Index Funds - Hybrid Fund', 'HDFC Nifty LargeMidcap250 Plus 8-13 yr G-sec 70:30 Index Fund - Direct Plan - Growth Option', 'hybrid'],
    // A silver fund is in a bucket of its own: see the test of the two metals below.
    ['Exchange Traded Funds (ETFs) - Silver ETF', 'Axis Silver ETF', 'commodity', 'silver'],
    ['Other Scheme - Gold ETF', 'HDFC Gold ETF - Growth Option', 'commodity', 'gold'],
    ['Exchange Traded Funds (ETFs) - Gold ETF', 'Axis Gold ETF', 'commodity', 'gold'],
    ['Exchange Traded Funds (ETFs) - Debt ETF', 'Mirae Asset Nifty 8-13 yr G-Sec ETF', 'debt'],
    ['Other Scheme - Other  ETFs', 'Nippon India ETF Nifty 1D Rate Liquid BeES - Direct Plan', 'debt'],
    ['Exchange Traded Funds (ETFs) - Other ETF', 'Groww Nifty India Defence ETF', 'equity'],
    ['Fund of Funds Scheme (Domestic) - Fund of Funds Scheme (Domestic)', 'Axis Gold Fund - Direct Plan - Growth option', 'commodity', 'gold'],
    ['Overseas Fund of Funds - Fund of Funds investing overseas', 'HSBC Brazil Fund - Direct Plan - Growth', 'intl'],
    ['Other Scheme - FoF Overseas', 'Franklin U. S. Opportunities Equity Active Fund of Funds - Direct Plan - Growth', 'intl'],
    ['Other Scheme - Index Funds', 'ICICI Prudential NASDAQ 100 Index Fund - Direct Plan - Growth', 'intl'],
  ]
  for (const [category, name, assetClass, bucket] of cases) {
    const f = fund(1, name, category)
    assert.equal(f.assetClass, assetClass, `${category} | ${name}`)
    if (bucket) assert.equal(f.bucket, bucket, `${category} | ${name}`)
  }
})

test('gold and silver are different holdings, and a fund of both is half of each', () => {
  const axisSilver = fund(150610, 'Axis Silver ETF', 'Exchange Traded Funds (ETFs) - Silver ETF')
  assert.deepEqual([HDFC_GOLD_FOF.bucketLabel, axisSilver.bucketLabel, EDELWEISS_GOLD_SILVER.bucketLabel], ['Gold', 'Silver', 'Gold and silver'])
  assert.deepEqual([NIPPON_SILVER_FOF.bucket, EDELWEISS_GOLD_SILVER.bucket, MIRAE_GOLD_SILVER.bucket], ['silver', 'gold_silver', 'gold_silver'])

  assert.equal(overlap(HDFC_GOLD_FOF, SBI_GOLD), 0.9)
  assert.equal(overlap(NIPPON_SILVER_FOF, axisSilver), 0.9)
  assert.equal(overlap(HDFC_GOLD_FOF, NIPPON_SILVER_FOF), 0.05)
  assert.equal(overlap(EDELWEISS_GOLD_SILVER, HDFC_GOLD_FOF), 0.5)
  assert.equal(overlap(EDELWEISS_GOLD_SILVER, NIPPON_SILVER_FOF), 0.5)
  assert.equal(overlap(EDELWEISS_GOLD_SILVER, MIRAE_GOLD_SILVER), 0.9)
  // In a list of funds the two metals are not counted as one kind of holding.
  const insights = overlapInsights([HDFC_GOLD_FOF, NIPPON_SILVER_FOF], overlapPairs([HDFC_GOLD_FOF, NIPPON_SILVER_FOF]))
  assert.ok(!insights.some((line) => line.includes('2 funds in')), insights.join(' | '))
})

test('the name decides what a wrapper holds, and a former name does not', () => {
  const cases: [category: string, name: string, assetClass: string, bucket: string][] = [
    // The feed files these two metal ETFs under equity.
    [EQ_ETF, 'Aditya Birla Sun Life Gold ETF', 'commodity', 'gold'],
    [EQ_ETF, 'Aditya Birla Sun Life Silver ETF', 'commodity', 'silver'],
    [ETF, 'Tata Silver Exchange Traded Fund', 'commodity', 'silver'],
    // Shares of companies that mine gold abroad, not the metal.
    [FOF_ABROAD, 'DSP World Gold Mining Overseas Equity Omni FoF - Direct Plan - Growth', 'intl', 'intl'],
    // An index of companies that produce commodities is an index of shares.
    [ETF, 'ICICI Prudential Nifty Commodities ETF', 'equity', 'index'],
    [IDX, 'Kotak Nifty Commodities Index Fund - Direct Plan - Growth', 'equity', 'index'],
    // "Income" in a payout option says nothing about what the fund holds.
    [IDX, 'Taurus Nifty 50 Index Fund - Direct Plan - Income Distribution cum Capital Withdrawal', 'equity', 'index'],
    [IDX_NEW, 'Groww Nifty 50 Index Fund - Direct Plan - Income Distribution cum capital withdrawal', 'equity', 'index'],
    // Shares and government bonds in one index, whether or not the category says so.
    ['Index Funds - Hybrid Fund', 'Mirae Asset Nifty200 Momentum 30 Plus 8-13yr G-Sec 75:25 Index Fund - Direct Plan - Growth', 'hybrid', 'hybrid'],
    [IDX, 'Edelweiss Nifty LargeMidcap250 Plus 8-13yr G-Sec 70:30 Index Fund - Direct Plan - Growth', 'hybrid', 'hybrid'],
    [FOF, 'Bandhan Multi-Asset Passive FOF - Direct Plan - Growth', 'hybrid', 'multi_asset'],
    [FOF_NEW, 'Nippon India Multi - Asset Omni FoF - Regular Plan - Growth Option', 'hybrid', 'multi_asset'],
    [FOF, 'Bandhan Aggressive Hybrid Passive FOF - Direct Plan - Growth', 'hybrid', 'hybrid_agg'],
    [FOF, 'Bandhan Income Plus Arbitrage Active FOF - Direct Plan - Growth', 'debt', 'debt'],
    [FOF, 'Quantum Diversified Equity All Cap Active FOF - Direct Plan - Growth Option', 'equity', 'equity_other'],
    [IDX, 'Edelweiss NIFTY PSU Bond Plus SDL Apr 2026 50:50 Index Fund - Direct Plan - Growth', 'debt', 'debt'],
    // What a fund was called before describes some other fund.
    [FOF_NEW, 'HSBC Income Plus Arbitrage Active FOF (erstwhile HSBC Managed Solution India - Conservative Plan) - Direct Plan - Growth', 'debt', 'debt'],
    [FOF_NEW, 'HSBC Aggressive Hybrid Active FOF (erstwhile HSBC Managed Solutions India - Growth fund) - Direct Plan - Growth', 'hybrid', 'hybrid_agg'],
    [FOF_NEW, 'HSBC Multi Asset Active FOF (erstwhile HSBC Managed Solutions India - Moderate Fund) - Direct Plan - Growth', 'hybrid', 'multi_asset'],
    ['Equity Scheme - Large Cap Fund', 'ICICI Prudential Large Cap Fund (erstwhile Bluechip Fund) - Direct Plan - Growth', 'equity', 'largecap'],
    ['Equity Scheme - Value Fund', 'ICICI Prudential Value Fund (erstwhile Value Discovery Fund) - Direct Plan - Growth', 'equity', 'value'],
    ['Hybrid Scheme - Conservative Hybrid Fund', 'Sundaram Conservative Hybrid Fund (Formerly Known as Sundaram Debt Oriented Hybrid Fund) - Direct Plan - GROWTH', 'hybrid', 'hybrid_cons'],
    // The outer bracket of this former name is never closed.
    ['Equity Scheme - ELSS', 'Union ELSS Tax Saver Fund (Formerly Union Tax Saver (ELSS) Fund - Direct Plan - Growth Option', 'equity', 'elss'],
    // Filed under equity, invested abroad.
    ['Equity Scheme - Sectoral/ Thematic', 'ICICI Prudential US Bluechip Equity Fund - Direct Plan - Growth', 'intl', 'intl'],
    ['Equity Schemes - Sectoral Fund', 'Nippon India Banking & Financial Services Fund - Direct Plan - Growth Option', 'equity', 'sectoral'],
    // A debt category decides, whatever the name says. This row is put together from two
    // real things: the name the feed gives as a Sundaram fund's former one, which says
    // banking and nothing about debt, and the other wording of that fund's category.
    ['Debt Scheme - Banking and PSU Fund', 'Sundaram Banking and PSU Fund - Direct Plan - GROWTH', 'debt', 'debt'],
    // Solution-oriented funds say what they hold in the plan name, when they say it at all.
    ['Solution Oriented Scheme - Retirement Fund', 'Tata Retirement Savings Fund-Conservative Plan - Direct Plan - Growth Option', 'hybrid', 'hybrid'],
    ['Solution Oriented Scheme - Children\u2019s Fund', 'SBI CHILDREN\'S FUND - SAVINGS PLAN - Direct Plan - Growth', 'hybrid', 'hybrid'],
    ['Solution Oriented Scheme - Retirement Fund', 'Tata Retirement Savings Fund-Progressive Plan - Direct Plan - Growth Option', 'equity', 'equity_other'],
    // The category wordings from before 2018, which closed-ended schemes still carry.
    ['ELSS', 'SBI Long Term Advantage Fund - Series IV - Direct Plan - Growth', 'equity', 'elss'],
    ['Income', 'BANDHAN FIXED TERM PLAN SERIES - 179 (3652 DAYS) - Direct Plan - Growth', 'debt', 'debt'],
    ['Growth', 'Sahara Growth Fund-Growth', 'equity', 'equity_other'],
    ['IDF', 'UTI FIIF Half Yearly Plan I - Regular Plan - IDCW', 'debt', 'debt'],
    ['Income/Debt Oriented Schemes - Gilt Fund', 'Canara Robeco Gilt Fund - Direct Plan - GROWTH OPTION', 'debt', 'gilt'],
    ['Hybrid Scheme - Arbitrage Fund', 'BANDHAN Arbitrage Fund - Direct Plan - Growth', 'hybrid', 'arbitrage'],
  ]
  for (const [category, name, assetClass, bucket] of cases) {
    const f = fund(1, name, category)
    assert.deepEqual([f.assetClass, f.bucket], [assetClass, bucket], `${category} | ${name}`)
  }
  // A fund that holds no shares is not a copy of a share index, whatever its name mentions.
  for (const f of [EDELWEISS_BOND, HDFC_GOLD_FOF, fund(2, 'HDFC Nifty LargeMidcap250 Plus 8-13 yr G-sec 70:30 Index Fund - Direct Plan - Growth Option', 'Index Funds - Hybrid Fund')]) {
    assert.equal(f.indexKey, undefined, f.name)
  }
})

test('an index is known by its whole name, however the fund house spells it', () => {
  const cases: [fund: OverlapFund, index: string | undefined, variant?: string][] = [
    [TAURUS_50, 'nifty50'],
    [SBI_NIFTY, 'nifty50'],
    [fund(3, 'Nippon India ETF Nifty 50 BeES - Direct Plan', ETF), 'nifty50'],
    [HDFC_50_EQUAL, 'nifty50', 'equal weight'],
    [DSP_50_EQUAL, 'nifty50', 'equal weight'],
    [NIPPON_50_VALUE, 'nifty50', 'value 20'],
    [MOTILAL_500, 'nifty500'],
    [UTI_500_VALUE, 'nifty500', 'value 50'],
    [fund(3, 'Axis Nifty500 Value 50 Index Fund - Direct Plan - Growth Option', IDX_NEW), 'nifty500', 'value 50'],
    [UTI_NEXT_50, 'niftynext50'],
    [BANDHAN_100, 'nifty100'],
    [fund(3, 'Sundaram Nifty 100 Equal Weight Fund (Formerly Known as Principal Nifty 100 Equal Weight Fund) - Direct Plan - GROWTH', IDX), 'nifty100', 'equal weight'],
    [HDFC_SENSEX, 'sensex'],
    // The shares that come after the Sensex are another index, not a kind of Sensex.
    [DSP_SENSEX_NEXT_30, 'sensex next 30'],
    [fund(3, 'UTI - BSE Sensex Next 50 Exchange Traded Fund - Direct Plan - Growth', EQ_ETF), 'sensex next 50'],
    [ABSL_MIDCAP_150, 'midcap150'],
    [AXIS_MIDCAP_50, 'midcap150', '50'],
    [MOTILAL_SMALLCAP_250, 'smallcap250'],
    [MOTILAL_BANK, 'niftybank'],
    [ICICI_NASDAQ, 'nasdaq100'],
    [INVESCO_NASDAQ, 'nasdaq100'],
    [MOTILAL_SP500, 'sp500'],
    [fund(3, 'Mirae Asset S&P 500 Top 50 ETF Fund of Fund - Direct Plan - Growth', FOF_NEW), 'sp500', 'top 50'],
    // Other names for the Nifty 500's and the Nifty 100's companies.
    [ICICI_BSE_500, 'nifty500'],
    [fund(3, 'ICICI Prudential BSE 500 ETF FOF - Regular Plan - Growth', FOF), 'nifty500'],
    [GROWW_TOTAL_MARKET, 'nifty500'],
    [fund(3, 'Aditya Birla Sun Life BSE Total Market ETF', EQ_ETF), 'nifty500'],
    [fund(3, 'Motilal Oswal BSE 1000 Index Fund - Regular Plan - Growth', IDX), 'nifty500'],
    [fund(3, 'SBI BSE 100 ETF - Regular Plan - IDCW', ETF), 'nifty100'],
    [ZERODHA_LARGEMID, 'largemidcap250'],
    [EDELWEISS_LARGEMID, 'largemidcap250'],
    // Indices with no pattern of their own are read from the name.
    [KOTAK_PSU_BANK, 'niftypsubank'],
    [NIPPON_PSU_BANK, 'niftypsubank'],
    [SBI_BSE_PSU_BANK, 'bsepsubank'],
    [ICICI_PRIVATE_BANK, 'niftyprivatebank'],
    [NIPPON_PHARMA, 'niftypharma'],
    [AXIS_HEALTHCARE, 'niftyhealthcare'],
    [HDFC_MOMENTUM, 'nifty200momentum30'],
    [UTI_MOMENTUM, 'nifty200momentum30'],
    [fund(3, 'ICICI Prudential Nifty Alpha Low- Volatility 30 ETF', ETF), 'niftyalphalowvolatility30'],
    [fund(3, 'ICICI Prudential Nifty Alpha Low - Volatility 30 ETF FOF - Direct Plan - IDCW', FOF), 'niftyalphalowvolatility30'],
    [fund(3, 'UTI Nifty Alpha Low-Volatility 30 Index Fund - Regular Plan - Growth', IDX_NEW), 'niftyalphalowvolatility30'],
    [fund(3, 'Motilal Oswal Nifty Capital Market Index Fund - Direct Plan - Growth', IDX), 'niftycapitalmarket'],
    [fund(3, 'Tata Nifty Capital Markets Index Fund - Regular Plan - IDCW Payout Option', IDX), 'niftycapitalmarket'],
    [fund(3, 'Mirae Asset Nifty EV and New Age Automotive ETF', EQ_ETF), 'niftyevandnewageautomotive'],
    [fund(3, 'Groww Nifty EV & New Age Automotive ETF', 'Exchange Traded Funds (ETFs) - Other ETF'), 'niftyevandnewageautomotive'],
    [fund(3, 'ICICI Prudential Nifty Financial Services Ex-Bank ETF', ETF), 'niftyfinancialservicesexbank'],
    [fund(3, 'Tata Nifty India Digital Exchange Traded Fund', ETF), 'niftyindiadigital'],
    [fund(3, 'Nippon India ETF Nifty Dividend Opportunities 50 - Direct Plan', ETF), 'niftydividendopportunities50'],
    [KOTAK_MSCI, 'msciindia'],
    [MIRAE_FANG, 'nysefang'],
    [MIRAE_FANG_FOF, 'nysefang'],
    [MIRAE_HANG_SENG_TECH, 'hangsengtech'],
    // No index is named, or only who publishes one.
    [CPSE, undefined],
    [BHARAT_22, undefined],
    [fund(3, 'HDFC NIFTY GROWTH SECTORS 15 ETF - Growth Option', ETF), undefined],
    [fund(3, 'Nippon India ETF Hang Seng BeES - Direct Plan', ETF), undefined],
    [FRANKLIN_LARGE, undefined],
    [NIPPON_BANKING, undefined],
  ]
  for (const [f, index, variant] of cases) assert.deepEqual([f.indexKey, f.indexVariant], [index, variant], f.name)
})

test('copies of one index overlap fully, strategies on it partly, and other indices hardly', () => {
  const cases: [a: OverlapFund, b: OverlapFund, score: number][] = [
    [TAURUS_50, SBI_NIFTY, 0.97],
    [KOTAK_PSU_BANK, NIPPON_PSU_BANK, 0.97],
    [HDFC_MOMENTUM, UTI_MOMENTUM, 0.97],
    [MOTILAL_500, ICICI_BSE_500, 0.97],
    [MOTILAL_500, GROWW_TOTAL_MARKET, 0.97],
    [ZERODHA_LARGEMID, EDELWEISS_LARGEMID, 0.97],
    [ICICI_NASDAQ, INVESCO_NASDAQ, 0.97],
    [MIRAE_FANG, MIRAE_FANG_FOF, 0.97],
    // A strategy on an index against the index, against itself and against another strategy.
    [TAURUS_50, HDFC_50_EQUAL, 0.6],
    [HDFC_50_EQUAL, DSP_50_EQUAL, 0.97],
    [HDFC_50_EQUAL, NIPPON_50_VALUE, 0.4],
    [ABSL_MIDCAP_150, AXIS_MIDCAP_50, 0.6],
    [MOTILAL_500, UTI_500_VALUE, 0.6],
    // Different indices of the same companies.
    [TAURUS_50, HDFC_SENSEX, 0.85],
    [TAURUS_50, BANDHAN_100, 0.85],
    [TAURUS_50, MOTILAL_500, 0.6],
    [BANDHAN_100, MOTILAL_500, 0.6],
    [ZERODHA_LARGEMID, MOTILAL_500, 0.6],
    [ZERODHA_LARGEMID, BANDHAN_100, 0.5],
    [ZERODHA_LARGEMID, ABSL_MIDCAP_150, 0.5],
    [ZERODHA_LARGEMID, TAURUS_50, 0.4],
    [KOTAK_MSCI, TAURUS_50, 0.6],
    [KOTAK_MSCI, BANDHAN_100, 0.85],
    [ICICI_PRIVATE_BANK, MOTILAL_BANK, 0.7],
    [AXIS_HEALTHCARE, NIPPON_PHARMA, 0.7],
    [ICICI_NASDAQ, MOTILAL_SP500, 0.45],
    [ICICI_NASDAQ, MIRAE_FANG, 0.45],
    // The same sector from the other index publisher.
    [KOTAK_PSU_BANK, SBI_BSE_PSU_BANK, 0.8],
    [AXIS_HEALTHCARE, MOTILAL_BSE_HEALTHCARE, 0.8],
    // A strategy caps what two different indices can share.
    [UTI_500_VALUE, TAURUS_50, 0.5],
    [HDFC_50_EQUAL, HDFC_SENSEX, 0.5],
    // Indices with nothing known in common.
    [KOTAK_PSU_BANK, ICICI_AUTO, 0.15],
    [KOTAK_PSU_BANK, ICICI_PRIVATE_BANK, 0.15],
    [KOTAK_PSU_BANK, TAURUS_50, 0.15],
    [HDFC_MOMENTUM, UTI_QUALITY, 0.15],
    [HDFC_MOMENTUM, TAURUS_50, 0.15],
    [TAURUS_50, UTI_NEXT_50, 0.15],
    [HDFC_SENSEX, DSP_SENSEX_NEXT_30, 0.15],
    [ZERODHA_LARGEMID, MOTILAL_SMALLCAP_250, 0.15],
    [MIRAE_HANG_SENG_TECH, ICICI_NASDAQ, 0.15],
    // A foreign index and an Indian one are different asset classes.
    [ICICI_NASDAQ, TAURUS_50, 0.04],
    [MIRAE_HANG_SENG_TECH, TAURUS_50, 0.04],
  ]
  for (const [a, b, score] of cases) assert.equal(overlap(a, b), score, `${a.name} and ${b.name}`)
  assert.equal(estimateOverlap(TAURUS_50, TAURUS_50), 1)
  assert.deepEqual([ICICI_NASDAQ.assetClass, ICICI_NASDAQ.bucket, ICICI_NASDAQ.bucketLabel], ['intl', 'intl_index', 'International index'])
})

test('an index fund is compared with other funds as what it holds', () => {
  const cases: [a: OverlapFund, b: OverlapFund, score: number][] = [
    // A broad large-cap or whole-market index.
    [TAURUS_50, FRANKLIN_LARGE, 0.72],
    [TAURUS_50, BANDHAN_FLEXI, 0.55],
    [MOTILAL_500, BANDHAN_FLEXI, 0.55],
    [TAURUS_50, HDFC_MID, 0.15],
    [TAURUS_50, NIPPON_SMALL, 0.1],
    // A mid-cap or small-cap index is a mid-cap or small-cap fund.
    [ABSL_MIDCAP_150, HDFC_MID, 0.8],
    [ABSL_MIDCAP_150, FRANKLIN_LARGE, 0.15],
    [ABSL_MIDCAP_150, BANDHAN_FLEXI, 0.42],
    [AXIS_MIDCAP_50, HDFC_MID, 0.8],
    [MOTILAL_SMALLCAP_250, NIPPON_SMALL, 0.78],
    [MOTILAL_SMALLCAP_250, FRANKLIN_LARGE, 0.1],
    [MOTILAL_SMALLCAP_250, BANDHAN_FLEXI, 0.3],
    [ZERODHA_LARGEMID, MIRAE_LARGEMID, 0.72],
    [ZERODHA_LARGEMID, FRANKLIN_LARGE, 0.55],
    // An index of one sector or strategy is a narrow slice of the market.
    [ICICI_AUTO, FRANKLIN_LARGE, 0.25],
    [ICICI_AUTO, BANDHAN_FLEXI, 0.25],
    [MOTILAL_BANK, FRANKLIN_LARGE, 0.25],
    [MOTILAL_BANK, NIPPON_BANKING, 0.4],
    [HDFC_MOMENTUM, FRANKLIN_LARGE, 0.25],
    [UTI_NEXT_50, FRANKLIN_LARGE, 0.25],
    // So is a fund that names no index we can read.
    [CPSE, FRANKLIN_LARGE, 0.25],
    [CPSE, TAURUS_50, 0.25],
    [CPSE, BHARAT_22, 0.4],
    // Funds that pick their own shares, by SEBI's size bands.
    [FRANKLIN_LARGE, HDFC_MID, 0.15],
    [FRANKLIN_LARGE, NIPPON_SMALL, 0.1],
    [HDFC_MID, NIPPON_SMALL, 0.35],
    [FRANKLIN_LARGE, BANDHAN_FLEXI, 0.6],
    // Shares against anything that is not shares.
    [FRANKLIN_LARGE, HDFC_GOLD_FOF, 0.04],
    [NIPPON_BANKING, fund(4, 'ICICI Prudential Banking and PSU Debt Fund - Direct Plan - Growth', 'Income/Debt Oriented Schemes - Banking and PSU Debt Fund'), 0.04],
    [TAURUS_50, fund(4, 'HDFC Nifty LargeMidcap250 Plus 8-13 yr G-sec 70:30 Index Fund - Direct Plan - Growth Option', 'Index Funds - Hybrid Fund'), 0.04],
  ]
  for (const [a, b, score] of cases) assert.equal(overlap(a, b), score, `${a.name} and ${b.name}`)
})

test('pairs come most alike first, with a label and a plain summary', () => {
  assert.deepEqual([1, 0.8, 0.79, 0.6, 0.59, 0.4, 0.39, 0.2, 0.19, 0].map(overlapLabel), ['Very high', 'Very high', 'High', 'High', 'Moderate', 'Moderate', 'Low', 'Low', 'Minimal', 'Minimal'])

  const funds = [TAURUS_50, HDFC_GOLD_FOF, UTI_50, FRANKLIN_LARGE]
  const pairs = overlapPairs(funds)
  assert.equal(pairs.length, 6)
  assert.deepEqual(pairs.map((p) => p.score), [0.97, 0.72, 0.72, 0.04, 0.04, 0.04])
  assert.deepEqual([pairs[0].a.code, pairs[0].b.code], [118881, 120716])

  assert.deepEqual(overlapInsights(funds, pairs), [
    '3 fund pairs likely hold most of the same securities (60%+ estimated overlap). Holding both funds of such a pair adds cost and concentration without extra diversification.',
    '2 funds in "Index / ETF": Taurus Nifty 50 Index Fund, UTI Nifty 50 Index Fund.',
    'Not represented: debt, hybrid, international. Another asset class is the most reliable way to cut overlap.',
  ])
  const spread = [TAURUS_50, HDFC_GOLD_FOF, EDELWEISS_BOND, ICICI_NASDAQ, fund(5, 'DSP Aggressive Hybrid Fund - Direct Plan - Growth', 'Hybrid Scheme - Aggressive Hybrid Fund')]
  assert.deepEqual(overlapInsights(spread, overlapPairs(spread)), ['No strongly overlapping pairs. Your funds look reasonably diversified across categories.'])
  const one = overlapInsights([TAURUS_50, UTI_50], overlapPairs([TAURUS_50, UTI_50]))
  assert.deepEqual(one, [
    '1 fund pair likely holds most of the same securities (60%+ estimated overlap). Holding both adds cost and concentration without extra diversification.',
    '2 funds in "Index / ETF": Taurus Nifty 50 Index Fund, UTI Nifty 50 Index Fund.',
    'Not represented: debt, hybrid, commodities, international. Another asset class is the most reliable way to cut overlap.',
  ])

  // Names as the feed has them. Nearly every live scheme marks its plan with a dash, and
  // whatever follows the plan is the option, however it is worded or misspelt.
  const shortened: [name: string, short: string][] = [
    ['UTI Nifty 50 Index Fund - Direct Plan - Growth', 'UTI Nifty 50 Index Fund'],
    ['Tata Nifty 50 Index Fund - Direct Plan', 'Tata Nifty 50 Index Fund'],
    ['Quantum Value Fund - Direct Plan - Growth Option', 'Quantum Value Fund'],
    ['HDFC Balanced Advantage Fund - Regular Plan - IDCW Option', 'HDFC Balanced Advantage Fund'],
    ['Axis Multi Asset Allocation Fund - Direct Plan - Growth Option Option', 'Axis Multi Asset Allocation Fund'],
    ['Kotak Short Term Fund - Direct Plan - (Growth)', 'Kotak Short Term Fund'],
    ['PGIM India Dynamic Term Fund - Regular Plan - Regular Growth', 'PGIM India Dynamic Term Fund'],
    ['Aditya Birla Sun Life Medium to Long Term Fund - Regular Plan - Quarterly IDCW', 'Aditya Birla Sun Life Medium to Long Term Fund'],
    ['Kotak Mid Cap Fund - Regular Plan - IDCW - Payout & Re-investment of Income Distribution cum capital withdrawal option', 'Kotak Mid Cap Fund'],
    ['Kotak Arbitrage Fund - Regular Plan - IDCW - Payout & Re-investment of Income Distribution cum capital withdrawal optio', 'Kotak Arbitrage Fund'],
    ['Kotak Aggressive Hybrid Fund - Regular Plan - Payout of Income Distribution cum capital withdrawal option- Direct', 'Kotak Aggressive Hybrid Fund'],
    ['Nippon India Growth Mid Cap Fund - Regular Plan - Bonus Option', 'Nippon India Growth Mid Cap Fund'],
    ['JM Liquid Fund - Regular Plan - Super Institutional Plan - Growth Option', 'JM Liquid Fund'],
    // A plan that is a portfolio of its own is part of the name.
    ['HDFC Retirement Fund - Equity Plan - Regular Plan - Growth Option', 'HDFC Retirement Fund - Equity Plan'],
    ['UTI - Unit Linked Insurance Plan - Regular Plan - Growth', 'UTI - Unit Linked Insurance Plan'],
    ['Nippon India Index Fund - Nifty 50 Plan - Regular Plan - Growth Option', 'Nippon India Index Fund - Nifty 50 Plan'],
    // A dash that belongs to the name stays, and a doubled one before the plan goes.
    ['UTI - Gilt Fund - Regular Plan - Discontinued PF Plan Dividend', 'UTI - Gilt Fund'],
    ['ICICI Prudential Liquid Fund - - Regular Plan - IDCW Others', 'ICICI Prudential Liquid Fund'],
    ['MOF30-Regular Plan-Dividend', 'MOF30'],
    // The option with no plan before it, as older schemes have it.
    ['LIC MF Gilt Fund - Growth', 'LIC MF Gilt Fund'],
    ['Sahara Growth Fund-Growth', 'Sahara Growth Fund'],
    // Nothing to take off.
    ['Axis Silver ETF', 'Axis Silver ETF'],
    ['Quantum Gold ETF', 'Quantum Gold ETF'],
  ]
  // Forms with no dash before the plan. These three are made up, to keep the older rule.
  shortened.push(['Example Flexi Cap Fund Direct Growth', 'Example Flexi Cap Fund'], ['Example Flexi Cap Fund - Direct - Growth', 'Example Flexi Cap Fund'], ['Example Regular Savings Fund Regular Plan', 'Example Regular Savings Fund'])
  for (const [name, short] of shortened) assert.equal(shortName(name), short, name)
})

// ---------- the model's reply ----------

test('a model reply in the asked-for shape is used as it is', () => {
  const reply = {
    assessment: 'Two of the three funds are the same portfolio.',
    redundancies: [{ funds: ['Taurus Nifty 50 Index Fund', 'UTI Nifty 50 Index Fund'], overlap: 'high', why: 'Both copy the Nifty 50.' }],
    concentration: 'All of it is large Indian companies.',
    alternatives: [{ name: 'Parag Parikh Flexi Cap Fund', category: 'Flexi cap', why: 'Holds foreign shares too.' }],
  }
  assert.deepEqual(normalizeAiOverlap(reply), reply)
})

test('a model reply that drifts from the shape still renders', () => {
  const out = normalizeAiOverlap({
    // An object where a sentence was asked for, and a number.
    assessment: { summary: 'Mostly large caps.', detail: ['Little else.', 3] },
    concentration: 42,
    redundancies: [
      // One name where a list was asked for, and the level with the word the page adds itself.
      { funds: 'UTI Nifty 50 Index Fund', overlap: 'High overlap.', why: ['Same index.'] },
      { funds: ['A', '', null, 7], overlap: 'MODERATE' },
      // Nothing usable in these, so they are dropped.
      { funds: [], overlap: 'high' },
      'not an entry',
      null,
      ['nor', 'this'],
    ],
    // Bare names, an entry with no name, and more than the page will show.
    alternatives: ['HDFC Gold ETF Fund of Fund', { name: '  ', why: 'no name' }, { name: 'B', category: null, why: undefined }, 'C', 'D', 'E', 'F', 'G'],
    somethingElse: true,
  })
  assert.equal(out.assessment, 'Mostly large caps. Little else. 3')
  assert.equal(out.concentration, '42')
  assert.deepEqual(out.redundancies, [
    { funds: ['UTI Nifty 50 Index Fund'], overlap: 'high', why: 'Same index.' },
    { funds: ['A', '7'], overlap: 'moderate', why: '' },
  ])
  assert.deepEqual(out.alternatives.map((a) => a.name), ['HDFC Gold ETF Fund of Fund', 'B', 'C', 'D', 'E', 'F'])
  assert.deepEqual(out.alternatives[1], { name: 'B', category: '', why: '' })

  // One entry where a list was asked for.
  const single = normalizeAiOverlap({ redundancies: { funds: ['A', 'B'], overlap: 'low', why: 'x' }, alternatives: { name: 'Z' } })
  assert.deepEqual(single, { assessment: '', redundancies: [{ funds: ['A', 'B'], overlap: 'low', why: 'x' }], concentration: '', alternatives: [{ name: 'Z', category: '', why: '' }] })
  // Any one part is enough to show.
  assert.deepEqual(normalizeAiOverlap({ assessment: 'Fine as it is.' }), { assessment: 'Fine as it is.', redundancies: [], concentration: '', alternatives: [] })
  assert.equal(normalizeAiOverlap({ alternatives: 'Nifty Next 50 index fund' }).alternatives[0].name, 'Nifty Next 50 index fund')
})

test('a model reply with nothing usable in it is an error the user can act on', () => {
  const unusable = [null, undefined, '', 'Here is my analysis.', 7, true, [], [{ assessment: 'in a list' }], {}, { foo: 'bar' }, { assessment: '', redundancies: [], concentration: '  ', alternatives: [] }, { redundancies: [{}], alternatives: [{ why: 'no name' }] }]
  for (const raw of unusable) {
    assert.throws(() => normalizeAiOverlap(raw), (e: unknown) => e instanceof Error && e.message === AI_UNREADABLE, JSON.stringify(raw) ?? 'undefined')
  }
  assert.doesNotMatch(AI_UNREADABLE, /JSON|parse|undefined/i)
})

test('what follows the fund names of a redundancy reads as a sentence', () => {
  assert.equal(redundancyNote({ funds: ['A', 'B'], overlap: 'high', why: 'Both copy the Nifty 50.' }), ': high overlap. Both copy the Nifty 50.')
  assert.equal(redundancyNote({ funds: ['A', 'B'], overlap: 'high', why: '' }), ': high overlap.')
  assert.equal(redundancyNote({ funds: ['A', 'B'], overlap: '', why: 'Both copy the Nifty 50.' }), '. Both copy the Nifty 50.')
  assert.equal(redundancyNote({ funds: ['A', 'B'], overlap: '', why: '' }), '.')
  // With no funds named there is nothing to follow, so the note stands by itself.
  assert.equal(redundancyNote({ funds: [], overlap: 'high', why: 'Three large-cap funds.' }), 'High overlap. Three large-cap funds.')
  assert.equal(redundancyNote({ funds: [], overlap: '', why: 'Three large-cap funds.' }), 'Three large-cap funds.')
  assert.equal(redundancyNote({ funds: [], overlap: 'moderate', why: '' }), 'Moderate overlap.')
})

test('the prompt lists each fund with its house, category and returns', () => {
  const young = fund(6, 'Kotak MSCI India ETF', '')
  young.returns = { latest: 11, latestDate: '2026-12-24' }
  const prompt = overlapAiPrompt([TAURUS_50, young])
  assert.match(prompt, /^1\. Taurus Nifty 50 Index Fund - Direct Plan - Growth \| house: Test Mutual Fund \| category: Other Scheme - Index Funds \| 1Y: 10\.0% \| 3Y: n\/a$/m)
  // With no category from the feed, the one worked out here is given.
  assert.match(prompt, /^2\. Kotak MSCI India ETF \| house: Test Mutual Fund \| category: Index \/ ETF \| 1Y: n\/a \| 3Y: n\/a$/m)
  assert.match(prompt, /Return JSON only/)
})

// ---------- looking the suggestions up ----------

const realFetch = globalThis.fetch
let calls: string[] = []
/** What the search answers for a query, and what each scheme code answers. */
let hits: Record<string, { schemeCode: number; schemeName: string }[] | 'fail'> = {}
let schemes: Record<number, { name: string; house?: string; last: string } | 'fail'> = {}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const dmy = (iso: string) => iso.split('-').reverse().join('-')

beforeEach(() => {
  calls = []
  hits = {}
  schemes = {}
  resetStorage()
  clearMfCaches()
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    calls.push(url.pathname + url.search)
    if (url.pathname === '/mf/search') {
      const found = hits[url.searchParams.get('q') ?? '']
      return found === 'fail' ? json({ error: 'down' }, 404) : json(found ?? [])
    }
    const code = Number(url.pathname.split('/').pop())
    const scheme = schemes[code]
    if (!scheme || scheme === 'fail') return json({ error: 'down' }, 404)
    return json({
      meta: { fund_house: scheme.house ?? 'Test Mutual Fund', scheme_type: 'Open Ended Schemes', scheme_category: 'Equity Scheme - Flexi Cap Fund', scheme_code: code, scheme_name: scheme.name },
      data: [
        { date: dmy(scheme.last), nav: '120.0' },
        { date: '24-12-2020', nav: '50.0' },
      ],
      status: 'SUCCESS',
    })
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const TODAY = '2026-12-31'
const ALT = { name: 'Parag Parikh Flexi Cap Fund', category: 'Flexi cap', why: 'Holds foreign shares too.' }

test('a suggestion is matched to the live Direct-Growth scheme, not the first search hit', async () => {
  hits[ALT.name] = [
    { schemeCode: 1, schemeName: 'Parag Parikh Flexi Cap Fund - Regular Plan - Growth' },
    { schemeCode: 2, schemeName: 'Parag Parikh Long Term Value Fund - Direct Plan - Growth' },
    { schemeCode: 3, schemeName: 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth' },
  ]
  // The first Direct-Growth hit merged away years ago: its NAV stopped.
  schemes[2] = { name: 'Parag Parikh Long Term Value Fund - Direct Plan - Growth', last: '2021-03-12' }
  schemes[3] = { name: 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth', house: 'PPFAS Mutual Fund', last: '2026-12-24' }
  schemes[1] = { name: 'Parag Parikh Flexi Cap Fund - Regular Plan - Growth', last: '2026-12-24' }

  const [out] = await enrichAlternatives([ALT], TODAY)
  assert.deepEqual([out.code, out.matchedName, out.fundHouse], [3, 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth', 'PPFAS Mutual Fund'])
  assert.deepEqual([out.name, out.category, out.why], [ALT.name, ALT.category, ALT.why])
  assert.equal(out.returns?.latestDate, '2026-12-24')
  assert.equal(out.returns?.latest, 120)
  // Direct-Growth hits are tried before the rest, in the order the search gave them.
  assert.deepEqual(calls, ['/mf/search?q=Parag%20Parikh%20Flexi%20Cap%20Fund', '/mf/2', '/mf/3'])
})

test('a hit that will not load is passed over, and at most four are tried', async () => {
  hits[ALT.name] = [1, 2, 3, 4, 5, 6].map((n) => ({ schemeCode: n, schemeName: `Fund ${n} - Direct Plan - Growth` }))
  schemes[1] = 'fail'
  schemes[2] = { name: 'Fund 2 - Direct Plan - Growth', last: '2019-01-01' }
  schemes[3] = { name: 'Fund 3 - Direct Plan - Growth', last: '2026-12-24' }
  const [found] = await enrichAlternatives([ALT], TODAY)
  assert.equal(found.code, 3)

  // Every one of the first four is dead or will not load: the fifth is not asked for.
  clearMfCaches()
  calls = []
  schemes[3] = 'fail'
  schemes[4] = { name: 'Fund 4 - Direct Plan - Growth', last: '2019-01-01' }
  schemes[5] = { name: 'Fund 5 - Direct Plan - Growth', last: '2026-12-24' }
  const [none] = await enrichAlternatives([ALT], TODAY)
  assert.deepEqual(none, ALT)
  assert.ok(!calls.includes('/mf/5'), calls.join(' '))
})

test('a suggestion that cannot be looked up is kept as the model wrote it', async () => {
  const other = { name: 'UTI Nifty Next 50 Index Fund', category: 'Index', why: 'Different companies.' }
  const third = { name: 'A fund that does not exist', category: '', why: '' }
  hits[ALT.name] = 'fail'
  hits[other.name] = [{ schemeCode: 9, schemeName: 'UTI Nifty Next 50 Index Fund - Direct Plan - Growth' }]
  schemes[9] = { name: 'UTI Nifty Next 50 Index Fund - Direct Plan - Growth', last: '2026-12-24' }
  // Each suggestion stands or falls alone, and nothing is thrown.
  const out = await enrichAlternatives([ALT, other, third], TODAY)
  assert.deepEqual(out[0], ALT)
  assert.equal(out[1].code, 9)
  assert.deepEqual(out[2], third)
  assert.deepEqual(await enrichAlternatives([], TODAY), [])
})
