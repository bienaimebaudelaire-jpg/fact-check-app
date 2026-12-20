// Recherche de vérifications déjà publiées via l'API Google Fact Check Tools (claims:search).
// Documentation : https://developers.google.com/fact-check/tools/api/reference/rest/v1alpha1/claims/search
//
// Règles produit :
// - français uniquement (languageCode=fr), pas de repli sur une autre langue ;
// - seuls les médias publics français listés dans OFFICIAL_PUBLISHERS sont retenus ;
// - le verdict du média est repris mot pour mot (textualRating), jamais traduit ni converti ;
// - aucun résultat retenu => « aucun résultat » (l'UI affiche « Impossible à déterminer ») ;
// - une panne ou un quota dépassé est une erreur, pas une absence de résultat.

const ENDPOINT = 'https://factchecktools.googleapis.com/v1alpha1/claims:search'
const PAGE_SIZE = 50
const TIMEOUT_MS = 10_000
export const MAX_QUERY_LENGTH = 500

/**
 * Médias publics français (audiovisuel public) dont on affiche les vérifications.
 * Comparaison sur le domaine de l'article de vérification (publisher.site, déduit de l'URL
 * par Google), sous-domaines inclus. Liste publique : elle est aussi affichée dans l'interface.
 */
export const OFFICIAL_PUBLISHERS: { name: string; site: string }[] = [
  { name: 'franceinfo (France Télévisions, Radio France)', site: 'francetvinfo.fr' },
  { name: 'France Télévisions', site: 'france.tv' },
  { name: 'Radio France', site: 'radiofrance.fr' },
  { name: 'France Inter', site: 'franceinter.fr' },
  { name: 'France Culture', site: 'franceculture.fr' },
  { name: 'France 24 (France Médias Monde)', site: 'france24.com' },
  { name: 'RFI (France Médias Monde)', site: 'rfi.fr' },
  { name: 'TV5Monde', site: 'tv5monde.com' },
  { name: 'Arte', site: 'arte.tv' },
  { name: 'LCP', site: 'lcp.fr' },
  { name: 'Public Sénat', site: 'publicsenat.fr' },
]

export type MediaReview = {
  /** L'affirmation que le média a réellement vérifiée (pas forcément la phrase saisie). */
  reviewedClaim: string
  claimant?: string
  publisherName: string
  publisherSite: string
  /** Verdict du média, tel quel. */
  rating: string
  reviewDate?: string
  url: string
  title?: string
}

export type FactCheckSearchResult =
  | { status: 'found'; reviews: MediaReview[] }
  | { status: 'none' }
  | { status: 'error'; message: string }

type ApiClaimReview = {
  publisher?: { name?: string; site?: string }
  url?: string
  title?: string
  reviewDate?: string
  textualRating?: string
  languageCode?: string
}

type ApiClaim = {
  text?: string
  claimant?: string
  claimDate?: string
  claimReview?: ApiClaimReview[]
}

export function buildSearchUrl(query: string, apiKey: string): string {
  const url = new URL(ENDPOINT)
  url.searchParams.set('query', query)
  url.searchParams.set('languageCode', 'fr')
  url.searchParams.set('pageSize', String(PAGE_SIZE))
  url.searchParams.set('key', apiKey)
  return url.toString()
}

function officialDomain(site: string | undefined): string | undefined {
  const host = site?.trim().toLowerCase().replace(/^www\./, '')
  if (!host) return undefined
  return OFFICIAL_PUBLISHERS.find(({ site: allowed }) => host === allowed || host.endsWith(`.${allowed}`))?.site
}

export function isOfficialPublisher(site: string | undefined): boolean {
  return officialDomain(site) !== undefined
}

function articleUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !isOfficialPublisher(url.hostname)) return undefined
    return url
  } catch {
    return undefined
  }
}

/** Un article peut vérifier plusieurs affirmations, avec des notes différentes. */
export function mediaReviewKey(review: MediaReview): string {
  return JSON.stringify([review.url, review.reviewedClaim, review.claimant ?? '', review.rating])
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalStrings(value: Record<string, unknown>, keys: string[]): boolean {
  return keys.every((key) => value[key] === undefined || typeof value[key] === 'string')
}

function isApiClaimReview(value: unknown): value is ApiClaimReview {
  if (!isRecord(value) || !optionalStrings(value, ['url', 'title', 'reviewDate', 'textualRating', 'languageCode'])) return false
  return value.publisher === undefined || (isRecord(value.publisher) && optionalStrings(value.publisher, ['name', 'site']))
}

function isApiClaim(value: unknown): value is ApiClaim {
  if (!isRecord(value) || !optionalStrings(value, ['text', 'claimant', 'claimDate'])) return false
  return value.claimReview === undefined || (Array.isArray(value.claimReview) && value.claimReview.every(isApiClaimReview))
}

export function normalizeReviews(claims: ApiClaim[]): MediaReview[] {
  const unique = new Map<string, MediaReview>()
  for (const claim of claims) {
    const reviewedClaim = claim.text?.trim()
    // Un titre d'article n'est pas nécessairement l'affirmation vérifiée (il peut la réfuter).
    if (!reviewedClaim) continue
    for (const review of claim.claimReview ?? []) {
      const rating = review.textualRating?.trim()
      const url = review.url?.trim() ? articleUrl(review.url.trim()) : undefined
      if (!rating || !url) continue
      // Ne pas se fier uniquement à publisher.site : le lien cliquable doit lui aussi être officiel.
      const site = review.publisher?.site?.trim().toLowerCase().replace(/^www\./, '') || url.hostname.replace(/^www\./, '')
      if (officialDomain(site) !== officialDomain(url.hostname)) continue
      if (review.languageCode && !/^fr(?:-[a-z0-9]+)*$/i.test(review.languageCode)) continue
      const item: MediaReview = {
        reviewedClaim,
        claimant: claim.claimant?.trim() || undefined,
        publisherName: review.publisher?.name?.trim() || site,
        publisherSite: site,
        rating,
        reviewDate: review.reviewDate || undefined,
        url: url.href,
        title: review.title?.trim() || undefined,
      }
      const key = mediaReviewKey(item)
      if (!unique.has(key)) unique.set(key, item)
    }
  }
  const time = (r: MediaReview) => (r.reviewDate ? Date.parse(r.reviewDate) || 0 : 0)
  return [...unique.values()].sort((a, b) => time(b) - time(a))
}

export async function searchFactChecks(
  query: string,
  { apiKey, fetch: fetchImpl = fetch }: { apiKey: string; fetch?: typeof fetch },
): Promise<FactCheckSearchResult> {
  let response: Response
  try {
    response = await fetchImpl(buildSearchUrl(query, apiKey), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error',
    })
  } catch {
    // Le message d'origine peut contenir l'URL, donc la clé : on ne le propage pas.
    return { status: 'error', message: 'Le service de vérification est injoignable.' }
  }
  if (!response.ok) {
    const message = response.status === 429
      ? 'Trop de demandes pour le moment. Réessayez dans quelques minutes.'
      : 'Le service de vérification a refusé la demande.'
    return { status: 'error', message }
  }
  let body: unknown
  try {
    body = await response.json()
    if (!isRecord(body) || 'error' in body) throw new Error('Invalid response')
    const claims = body.claims === undefined ? [] : body.claims
    if (!Array.isArray(claims) || !claims.every(isApiClaim)) throw new Error('Invalid claims')
    const reviews = normalizeReviews(claims)
    return reviews.length ? { status: 'found', reviews } : { status: 'none' }
  } catch {
    // Réponse illisible : on ne sait pas s'il y a des résultats, ce n'est donc pas « aucun résultat ».
    return { status: 'error', message: 'Le service de vérification a renvoyé une réponse illisible.' }
  }
}
