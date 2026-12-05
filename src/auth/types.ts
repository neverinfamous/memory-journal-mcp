/**
 * memory-journal-mcp — OAuth Types
 *
 * Type definitions for OAuth 2.0 components including
 * RFC 9728, RFC 8414, and RFC 7591 compliance.
 */

// =============================================================================
// RFC 9728 - Protected Resource Metadata
// =============================================================================

/**
 * OAuth 2.0 Protected Resource Metadata (RFC 9728)
 *
 * @see https://datatracker.ietf.org/doc/html/rfc9728
 */
export interface ProtectedResourceMetadata {
    /** Resource identifier (canonical URI) */
    resource: string

    /** Authorization servers that can issue tokens for this resource */
    authorization_servers?: string[]

    /** JWKS URI for token verification (optional, usually from auth server) */
    jwks_uri?: string

    /** Scopes supported by this resource */
    scopes_supported?: string[]

    /** Bearer token presentation methods supported */
    bearer_methods_supported?: ('header' | 'body' | 'query')[]

    /** Resource signing algorithms supported */
    resource_signing_alg_values_supported?: string[]

    /** Resource documentation URL */
    resource_documentation?: string

    /** Resource policy URI */
    resource_policy_uri?: string

    /** Resource terms of service URI */
    resource_tos_uri?: string
}

// =============================================================================
// RFC 8414 - Authorization Server Metadata
// =============================================================================

/**
 * OAuth 2.0 Authorization Server Metadata (RFC 8414)
 *
 * @see https://datatracker.ietf.org/doc/html/rfc8414
 */
export interface AuthorizationServerMetadata {
    /** Authorization server issuer identifier */
    issuer: string

    /** Authorization endpoint URL */
    authorization_endpoint?: string | undefined

    /** Token endpoint URL */
    token_endpoint: string

    /** JWKS URI */
    jwks_uri?: string | undefined

    /** Registration endpoint (RFC 7591) */
    registration_endpoint?: string | undefined

    /** Scopes supported */
    scopes_supported?: string[] | undefined

    /** Response types supported */
    response_types_supported?: string[] | undefined

    /** Response modes supported */
    response_modes_supported?: string[] | undefined

    /** Grant types supported */
    grant_types_supported?: string[] | undefined

    /** Token endpoint auth methods supported */
    token_endpoint_auth_methods_supported?: string[] | undefined

    /** Token endpoint auth signing algorithms */
    token_endpoint_auth_signing_alg_values_supported?: string[] | undefined

    /** Service documentation URL */
    service_documentation?: string | undefined

    /** UI locales supported */
    ui_locales_supported?: string[] | undefined

    /** OP policy URI */
    op_policy_uri?: string | undefined

    /** OP terms of service URI */
    op_tos_uri?: string | undefined

    /** Revocation endpoint */
    revocation_endpoint?: string | undefined

    /** Revocation endpoint auth methods */
    revocation_endpoint_auth_methods_supported?: string[] | undefined

    /** Introspection endpoint */
    introspection_endpoint?: string | undefined

    /** Introspection endpoint auth methods */
    introspection_endpoint_auth_methods_supported?: string[] | undefined

    /** Code challenge methods supported (PKCE) */
    code_challenge_methods_supported?: string[] | undefined
}

// =============================================================================
// JWKS Types
// =============================================================================

/**
 * JSON Web Key (JWK)
 */
export interface JWK {
    /** Key type (e.g., 'RSA', 'EC') */
    kty: string

    /** Key use ('sig' for signature, 'enc' for encryption) */
    use?: string

    /** Key operations */
    key_ops?: string[]

    /** Algorithm */
    alg?: string

    /** Key ID */
    kid?: string

    /** X.509 URL */
    x5u?: string

    /** X.509 certificate chain */
    x5c?: string[]

    /** X.509 certificate SHA-1 thumbprint */
    x5t?: string

    /** X.509 certificate SHA-256 thumbprint */
    'x5t#S256'?: string

    // RSA-specific fields
    /** RSA modulus */
    n?: string
    /** RSA public exponent */
    e?: string

    // EC-specific fields
    /** EC curve */
    crv?: string
    /** EC x coordinate */
    x?: string
    /** EC y coordinate */
    y?: string
}

/**
 * JSON Web Key Set (JWKS)
 */
export interface JWKSDocument {
    /** Array of JWK keys */
    keys: JWK[]
}

// =============================================================================
// Token Validation Types
// =============================================================================

/**
 * Result of token validation
 */
export interface TokenValidationResult {
    /** Whether the token is valid */
    valid: boolean

    /** Validated claims (if valid) */
    claims?: TokenClaims

    /** Error message (if invalid) */
    error?: string

    /** Error code (if invalid) */
    errorCode?: string
}

/**
 * Validated token claims
 */
export interface TokenClaims {
    /** Subject (user ID) */
    sub: string

    /** Granted scopes (parsed from space-delimited string) */
    scopes: string[]

    /** Token expiration time (Unix timestamp) */
    exp: number

    /** Token issued at time (Unix timestamp) */
    iat: number

    /** Token issuer */
    iss?: string | undefined

    /** Token audience */
    aud?: string | string[] | undefined

    /** Not before time (Unix timestamp) */
    nbf?: number | undefined

    /** JWT ID */
    jti?: string | undefined

    /** Client ID */
    client_id?: string | undefined

    /** Additional claims */
    [key: string]: unknown
}

// =============================================================================
// Configuration Types
// =============================================================================

/**
 * Resource server configuration
 */
export interface ResourceServerConfig {
    /** Resource identifier (canonical server URI) */
    resource: string

    /** Authorization servers that can issue tokens */
    authorizationServers: string[]

    /** Scopes supported by this resource */
    scopesSupported: string[]

    /** Bearer token methods accepted (default: ['header']) */
    bearerMethodsSupported?: ('header' | 'body' | 'query')[]
}

/**
 * Token validator configuration
 */
export interface TokenValidatorConfig {
    /** JWKS URI for key discovery */
    jwksUri: string

    /** Expected issuer */
    issuer: string

    /** Expected audience */
    audience: string

    /** Clock tolerance in seconds (default: 60) */
    clockTolerance?: number | undefined

    /** JWKS cache TTL in seconds (default: 3600) */
    jwksCacheTtl?: number | undefined

    /** Supported algorithms (default: ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512', 'EdDSA']) */
    algorithms?: string[] | undefined
}

/**
 * Authorization server discovery configuration
 */
export interface AuthServerDiscoveryConfig {
    /** Authorization server URL (issuer) */
    authServerUrl: string

    /** Cache TTL in seconds (default: 3600) */
    cacheTtl?: number | undefined

    /** Request timeout in milliseconds (default: 5000) */
    timeout?: number | undefined
}
