/**
 * memory-journal-mcp — Token Validator
 *
 * JWT access token validation using JWKS for signature verification.
 * Supports RSA, EC, and EdDSA asymmetric algorithms commonly used with OAuth 2.0.
 */

import type * as JoseModule from 'jose'
import type { TokenValidationResult, TokenClaims, TokenValidatorConfig } from './types.js'
import {
    InvalidTokenError,
    TokenExpiredError,
    InvalidSignatureError,
    JwksFetchError,
    AUTH_ERROR_CODES,
} from './errors.js'
import { parseScopes } from './scopes.js'
import { logger } from '../utils/logger.js'
import { isPrivateOrLoopbackAddress } from '../utils/network-safety.js'
import { createPinnedJwksFetch } from './jwks-custom-fetch.js'

type JoseNamespace = typeof JoseModule
let joseModulePromise: Promise<JoseNamespace> | null = null

async function loadJose(): Promise<JoseNamespace> {
    joseModulePromise ??= import('jose').catch((err: unknown) => {
        joseModulePromise = null
        throw err
    })
    return joseModulePromise
}

export const DEFAULT_SUPPORTED_ALGORITHMS: readonly string[] = Object.freeze([
    'RS256',
    'RS384',
    'RS512',
    'ES256',
    'ES384',
    'ES512',
    'EdDSA',
])

const ALLOWED_ASYMMETRIC_ALGORITHMS = new Set<string>(DEFAULT_SUPPORTED_ALGORITHMS)

/**
 * JWT Token Validator
 *
 * Validates OAuth 2.0 access tokens using JWKS for signature verification.
 */
export class TokenValidator {
    private readonly jwksUri: string
    private readonly jwksUrl: URL
    private readonly jwksHost: string
    private readonly issuer: string
    private readonly audience: string
    private readonly clockTolerance: number
    private readonly jwksCacheTtl: number
    private readonly algorithms: string[]
    private readonly allowPlaintextLoopback: boolean

    private jwks: JoseModule.JWTVerifyGetKey | null = null
    private joseModule: JoseNamespace | null = null
    private jwksExpiry = 0
    private preloadedJwksResponse: Response | null = null
    private preloadedJwksExpiry = 0

    constructor(config: TokenValidatorConfig) {
        this.jwksUri = config.jwksUri
        this.issuer = config.issuer
        this.audience = config.audience
        this.clockTolerance = config.clockTolerance ?? 60
        this.jwksCacheTtl = config.jwksCacheTtl ?? 3600
        const candidateAlgorithms =
            config.algorithms !== undefined && config.algorithms.length > 0
                ? config.algorithms
                : [...DEFAULT_SUPPORTED_ALGORITHMS]
        for (const alg of candidateAlgorithms) {
            if (!ALLOWED_ASYMMETRIC_ALGORITHMS.has(alg)) {
                throw new Error(
                    `Security Violation: Unsupported or unsafe JWT algorithm '${alg.slice(0, 32)}'. Only asymmetric algorithms are permitted.`
                )
            }
        }
        this.algorithms = [...candidateAlgorithms]
        this.allowPlaintextLoopback = config.allowPlaintextLoopback === true

        const issuerUrl = new URL(this.issuer)
        this.jwksUrl = new URL(this.jwksUri)
        if (issuerUrl.username !== '' || issuerUrl.password !== '' || this.jwksUrl.username !== '' || this.jwksUrl.password !== '') {
            throw new Error('Security Violation: Issuer and JWKS URLs must not include embedded credentials')
        }
        this.jwksHost = this.jwksUrl.hostname

        const isLoopback = (host: string): boolean =>
            host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'

        const isAllowedProtocol = (url: URL): boolean =>
            url.protocol === 'https:' ||
            (this.allowPlaintextLoopback && isLoopback(url.hostname) && url.protocol === 'http:')

        if (!isAllowedProtocol(issuerUrl)) {
            throw new Error(
                `Security Violation: Issuer must use HTTPS protocol (got ${this.issuer})`
            )
        }

        if (!isAllowedProtocol(this.jwksUrl)) {
            throw new Error(
                `Security Violation: JWKS URI must use HTTPS protocol (got ${this.jwksUri})`
            )
        }

        if (issuerUrl.origin !== this.jwksUrl.origin) {
            throw new Error(
                `Security Violation: JWKS URI origin (${this.jwksUrl.origin}) does not match Issuer origin (${issuerUrl.origin})`
            )
        }

        if (!isLoopback(issuerUrl.hostname) && isPrivateOrLoopbackAddress(issuerUrl.hostname)) {
            throw new Error(
                `Security Violation: SSRF Protection blocks private/loopback Issuer host (${issuerUrl.hostname})`
            )
        }

        if (!isLoopback(this.jwksUrl.hostname) && isPrivateOrLoopbackAddress(this.jwksUrl.hostname)) {
            throw new Error(
                `Security Violation: SSRF Protection blocks private/loopback JWKS host (${this.jwksUrl.hostname})`
            )
        }

        logger.info(`Token Validator initialized for issuer: ${issuerUrl.hostname}`, {
            module: 'AUTH',
            operation: 'init',
        })
    }

    /**
     * Validate an access token
     *
     * @param token - The JWT access token
     * @returns Validation result with claims or error
     */
    async validate(token: string): Promise<TokenValidationResult> {
        let jose: JoseNamespace | undefined
        try {
            jose = await loadJose()
            this.joseModule = jose

            const jwks = this.getJwks(jose)

            const { payload, protectedHeader } = await jose.jwtVerify(token, jwks, {
                issuer: this.issuer,
                audience: this.audience,
                clockTolerance: this.clockTolerance,
                algorithms: this.algorithms,
                // [INVARIANT]: jose only checks `exp` when present; require it so a signed token
                // without an expiry cannot become a permanent credential.
                requiredClaims: ['exp'],
            })

            if (protectedHeader.typ !== undefined) {
                if (typeof protectedHeader.typ !== 'string') {
                    throw new jose.errors.JWTClaimValidationFailed(
                        'Invalid JWT typ header: expected string',
                        payload,
                        'typ',
                        'check_failed'
                    )
                }
                const normalizedTyp = protectedHeader.typ
                    .trim()
                    .toLowerCase()
                    .replace(/^application\//, '')
                if (normalizedTyp !== 'jwt' && normalizedTyp !== 'at+jwt') {
                    // eslint-disable-next-line no-control-regex -- strip untrusted C0/C1 controls before error/log interpolation
                    const safeTyp = protectedHeader.typ.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 64)
                    throw new jose.errors.JWTClaimValidationFailed(
                        `Unsupported JWT typ header: ${safeTyp}`,
                        payload,
                        'typ',
                        'check_failed'
                    )
                }
            }

            const claims = this.extractClaims(payload, jose)

            if (logger.isLevelEnabled('debug')) {
                logger.debug(`Token validated for subject: ${claims.sub}`, {
                    module: 'AUTH',
                    operation: 'validate',
                    entityId: claims.sub,
                })
            }

            return {
                valid: true,
                claims,
            }
        } catch (error) {
            return this.handleValidationError(error, jose)
        }
    }

    /**
     * Get or refresh the JWKS.
     * [INVARIANT] `preloadedJwksResponse` is single-use and cleared on first consumption (body cannot be read twice).
     */
    private getJwks(jose: JoseNamespace): JoseModule.JWTVerifyGetKey {
        const now = Date.now()
        const ttlMs = this.jwksCacheTtl * 1000
        if (this.jwks && now < this.jwksExpiry && this.jwksExpiry - now <= ttlMs) {
            return this.jwks
        }
        if (
            this.preloadedJwksResponse !== null &&
            (now >= this.preloadedJwksExpiry || this.preloadedJwksExpiry - now > ttlMs)
        ) {
            this.preloadedJwksResponse = null
            this.preloadedJwksExpiry = 0
        }

        logger.info(`Fetching JWKS from: ${this.jwksHost || '[configured]'}`, {
            module: 'AUTH',
            operation: 'jwks-fetch',
        })

        try {
            const pinnedFetch = createPinnedJwksFetch({
                allowPlaintextLoopback: this.allowPlaintextLoopback,
            })
            const jwksFetch: typeof fetch = async (input, init) => {
                const cached = this.preloadedJwksResponse
                if (cached !== null) {
                    const fetchNow = Date.now()
                    if (
                        fetchNow >= this.preloadedJwksExpiry ||
                        this.preloadedJwksExpiry - fetchNow > ttlMs
                    ) {
                        this.preloadedJwksResponse = null
                        this.preloadedJwksExpiry = 0
                    } else {
                        const urlStr =
                            typeof input === 'string'
                                ? input
                                : input instanceof URL
                                  ? input.href
                                  : input.url
                        if (urlStr === this.jwksUrl.href || urlStr === this.jwksUri) {
                            this.preloadedJwksResponse = null
                            this.preloadedJwksExpiry = 0
                            return cached
                        }
                    }
                }
                return pinnedFetch(input, init)
            }
            this.jwks = jose.createRemoteJWKSet(this.jwksUrl, {
                cooldownDuration: 30000, // 30 seconds between retries
                cacheMaxAge: this.jwksCacheTtl * 1000,
                timeoutDuration: 5000, // Explicit 5s timeout to prevent socket hangs
                [jose.customFetch]: jwksFetch,
            })

            this.jwksExpiry = Date.now() + this.jwksCacheTtl * 1000

            logger.info(`JWKS cached for ${String(this.jwksCacheTtl)}s`, {
                module: 'AUTH',
                operation: 'jwks-cache',
            })

            return this.jwks
        } catch (error) {
            const cause = error instanceof Error ? error : new Error(String(error))

            logger.error('Failed to fetch JWKS', {
                module: 'AUTH',
                operation: 'jwks-fetch',
                error: cause.message,
            })

            throw new JwksFetchError(this.jwksUri, cause)
        }
    }

    /**
     * Extract and normalize token claims
     */
    private extractClaims(payload: JoseModule.JWTPayload, jose: JoseNamespace): TokenClaims {
        // Get scopes from 'scope' claim (space-delimited or array) or 'scopes' claim (array)
        let scopes: string[] = []

        if (typeof payload['scope'] === 'string') {
            scopes = parseScopes(payload['scope'])
        } else if (Array.isArray(payload['scopes'])) {
            scopes = payload['scopes'].filter((s): s is string => typeof s === 'string')
        } else if (Array.isArray(payload['scope'])) {
            scopes = payload['scope'].filter((s): s is string => typeof s === 'string')
        }

        // Defense in depth: jwtVerify is configured with requiredClaims: ['exp'], so this is
        // unreachable today. Fail closed (rather than defaulting to 0) if that ever changes.
        const { exp } = payload
        if (exp === undefined) {
            throw new jose.errors.JWTClaimValidationFailed(
                'missing required "exp" claim',
                payload,
                'exp',
                'missing'
            )
        }

        const rawSub: unknown = payload.sub
        const sub = typeof rawSub === 'string' ? rawSub.trim() : ''
        if (sub.length === 0) {
            throw new jose.errors.JWTClaimValidationFailed(
                'missing required "sub" claim',
                payload,
                'sub',
                'missing'
            )
        }

        const { client_id: rawClientId, ...restPayload } = payload
        const clientId = typeof rawClientId === 'string' ? rawClientId.trim() : ''
        return {
            ...restPayload,
            sub,
            scopes,
            exp,
            iat: payload.iat ?? 0,
            iss: payload.iss,
            aud: payload.aud,
            nbf: payload.nbf ?? undefined,
            jti: payload.jti,
            ...(clientId.length > 0 ? { client_id: clientId } : {}),
        }
    }

    /**
     * Handle validation errors and convert to TokenValidationResult
     */
    private handleValidationError(
        error: unknown,
        jose: JoseNamespace | undefined
    ): TokenValidationResult {
        if (jose !== undefined && error instanceof jose.errors.JWTExpired) {
            logger.warning('Token has expired', {
                module: 'AUTH',
                operation: 'validate',
            })

            return {
                valid: false,
                error: 'Invalid or expired token',
                errorCode: AUTH_ERROR_CODES.TOKEN_EXPIRED,
            }
        }

        if (jose !== undefined && error instanceof jose.errors.JWTClaimValidationFailed) {
            logger.warning(`Token claim validation failed: ${error.message}`, {
                module: 'AUTH',
                operation: 'validate',
            })

            return {
                valid: false,
                error: 'Invalid or expired token',
                errorCode: AUTH_ERROR_CODES.TOKEN_INVALID,
            }
        }

        if (jose !== undefined && error instanceof jose.errors.JWSSignatureVerificationFailed) {
            logger.warning('Token signature verification failed', {
                module: 'AUTH',
                operation: 'validate',
            })

            return {
                valid: false,
                error: 'Invalid or expired token',
                errorCode: AUTH_ERROR_CODES.SIGNATURE_INVALID,
            }
        }

        if (jose !== undefined && error instanceof jose.errors.JWKSNoMatchingKey) {
            logger.warning('No matching key found in JWKS', {
                module: 'AUTH',
                operation: 'validate',
            })

            return {
                valid: false,
                error: 'Invalid or expired token',
                errorCode: AUTH_ERROR_CODES.TOKEN_INVALID,
            }
        }

        const message = error instanceof Error ? error.message : String(error)

        logger.error(`Token validation failed: ${message}`, {
            module: 'AUTH',
            operation: 'validate',
        })

        return {
            valid: false,
            error: 'Invalid or expired token',
            errorCode: AUTH_ERROR_CODES.TOKEN_INVALID,
        }
    }

    /**
     * Refresh the JWKS cache
     */
    refreshJwks(): void {
        this.jwks = null
        this.jwksExpiry = 0
        this.preloadedJwksResponse = null
        this.preloadedJwksExpiry = 0
        if (this.joseModule !== null) {
            this.getJwks(this.joseModule)
        }
        logger.info('JWKS cache refreshed', { module: 'AUTH', operation: 'jwks-refresh' })
    }

    /**
     * Clear the JWKS cache
     */
    clearCache(): void {
        this.jwks = null
        this.jwksExpiry = 0
        this.preloadedJwksResponse = null
        this.preloadedJwksExpiry = 0
        logger.info('Token validator cache cleared', { module: 'AUTH', operation: 'cache-clear' })
    }

    /**
     * Convert a validation error to the appropriate OAuth error class
     */
    static toOAuthError(
        result: TokenValidationResult
    ): InvalidTokenError | TokenExpiredError | InvalidSignatureError {
        if (result.errorCode === AUTH_ERROR_CODES.TOKEN_EXPIRED) {
            return new TokenExpiredError()
        }

        if (result.errorCode === AUTH_ERROR_CODES.SIGNATURE_INVALID) {
            return new InvalidSignatureError()
        }

        return new InvalidTokenError(result.error)
    }

    /**
     * Preload JWKS to validate availability at startup
     */
    async preload(): Promise<void> {
        const jwksHost = this.jwksHost || '[configured]'

        logger.info(`Pre-fetching JWKS from: ${jwksHost}`, {
            module: 'AUTH',
            operation: 'jwks-preload',
        })

        try {
            const jwksFetch = createPinnedJwksFetch({
                allowPlaintextLoopback: this.allowPlaintextLoopback,
            })
            this.preloadedJwksResponse = await jwksFetch(this.jwksUri, {
                method: 'GET',
                signal: AbortSignal.timeout(10000),
                redirect: 'error',
            })
            this.preloadedJwksExpiry = Date.now() + this.jwksCacheTtl * 1000
            this.jwks = null
            this.jwksExpiry = 0
            const jose = await loadJose()
            this.joseModule = jose
            this.getJwks(jose)
        } catch (error) {
            const cause = error instanceof Error ? error : new Error(String(error))
            logger.error('Failed to pre-fetch JWKS at startup', {
                module: 'AUTH',
                operation: 'jwks-preload',
                error: cause.message,
            })
            throw new JwksFetchError(this.jwksUri, cause)
        }
    }
}

/**
 * Create a Token Validator instance
 */
export function createTokenValidator(config: TokenValidatorConfig): TokenValidator {
    return new TokenValidator(config)
}
