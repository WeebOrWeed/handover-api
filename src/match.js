// Matching logic for Handover auto-match.
//
// score = 0.30 * tagOverlap
//       + 0.25 * (rating / 5)
//       + 0.20 * fairness
//       + 0.15 * distanceScore
//       + (seller.premium ? 0.15 : 0)
//
// tagOverlap    = Jaccard(categoriesOf(request) ∩ categoriesOf(seller))
//                 + 0.5 * (# of equal enum tags among meeting_type, payment_split, product_location)
// distanceScore = 1 - min(distanceMiles, 50) / 50
// fairness      = 1 - min(sellerMatchesLast7Days, 20) / 20

const EARTH_RADIUS_MILES = 3958.8;
const MAX_DISTANCE_MILES = 50;
const MAX_FAIRNESS_MATCHES = 20;

// Enum tags compared for equality (0.5 each).
const ENUM_TAGS = ['meeting_type', 'payment_split', 'product_location'];

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/** Haversine distance in miles between two lat/lng points. Returns null when coords are missing. */
export function haversineMiles(lat1, lng1, lat2, lng2) {
  if (lat1 == null || lng1 == null || lat2 == null || lng2 == null) return null;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.sqrt(a));
}

/** Jaccard similarity of two arrays (treated as sets). 0 when both are empty. */
export function jaccard(a, b) {
  const setA = new Set(a || []);
  const setB = new Set(b || []);
  if (setA.size === 0 && setB.size === 0) return 0;
  let intersection = 0;
  for (const value of setA) {
    if (setB.has(value)) intersection += 1;
  }
  const union = new Set([...setA, ...setB]).size;
  return intersection / union;
}

/** tagOverlap component from the scoring formula. */
export function tagOverlap(requestTags, sellerTags) {
  const requestCats = (requestTags && requestTags.categories) || [];
  const sellerCats = (sellerTags && sellerTags.categories) || [];
  let overlap = jaccard(requestCats, sellerCats);

  for (const key of ENUM_TAGS) {
    const reqVal = requestTags && requestTags[key];
    const selVal = sellerTags && sellerTags[key];
    if (reqVal != null && reqVal !== '' && String(reqVal) === String(selVal)) {
      overlap += 0.5;
    }
  }
  return overlap;
}

/**
 * Seller preference filter: a seller is only a candidate when their preferred
 * categories intersect the request categories, or when they have no category
 * filter set (empty categories array).
 */
export function sellerMatchesFilter(sellerTags, requestTags) {
  const sellerCats = (sellerTags && sellerTags.categories) || [];
  const requestCats = (requestTags && requestTags.categories) || [];
  if (sellerCats.length === 0) return true; // no category filter set -> eligible
  return sellerCats.some((cat) => requestCats.includes(cat));
}

export function distanceScore(distanceMiles) {
  if (distanceMiles == null) return 0; // unknown distance -> no distance credit
  return 1 - Math.min(distanceMiles, MAX_DISTANCE_MILES) / MAX_DISTANCE_MILES;
}

export function fairnessScore(matchesLast7Days) {
  return 1 - Math.min(matchesLast7Days || 0, MAX_FAIRNESS_MATCHES) / MAX_FAIRNESS_MATCHES;
}

export function computeScore({ tagOverlap: tagOv, rating, fairness, distance, premium }) {
  return (
    0.3 * tagOv +
    0.25 * (rating / 5) +
    0.2 * fairness +
    0.15 * distance +
    (premium ? 0.15 : 0)
  );
}

function round(n, digits = 4) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/**
 * Score one seller against a request.
 * `request` and `seller` are full DB rows; `ctx` carries rating and
 * matchesLast7Days (computed by the caller).
 */
export function scoreCandidate(request, seller, { rating = 0, matchesLast7Days = 0 } = {}) {
  const requestTags = request.tags || {};
  const sellerTags = seller.seller_tags || {};

  const distance = haversineMiles(
    request.location_lat,
    request.location_lng,
    seller.location_lat,
    seller.location_lng,
  );

  const tagOv = tagOverlap(requestTags, sellerTags);
  const dist = distanceScore(distance);
  const fair = fairnessScore(matchesLast7Days);
  const premium = !!seller.premium;
  const ratingNum = Number(rating) || 0;

  const score = computeScore({
    tagOverlap: tagOv,
    rating: ratingNum,
    fairness: fair,
    distance: dist,
    premium,
  });

  const name = [seller.first_name, seller.last_name].filter(Boolean).join(' ').trim() || seller.email || '';

  return {
    sellerId: seller.id,
    score: round(score),
    name,
    rating: round(ratingNum, 2),
    distanceMiles: distance == null ? null : round(distance, 2),
    premium,
    // Weighted components that sum to `score`, for the match page breakdown.
    breakdown: {
      tagOverlap: round(0.3 * tagOv),
      rating: round(0.25 * (ratingNum / 5)),
      fairness: round(0.2 * fair),
      distance: round(0.15 * dist),
      premium: round(premium ? 0.15 : 0),
    },
  };
}
