/** Content of `UserTokenPolicy.issuerEndpointUrl` for JSON Web Tokens, as received. */
type IssuerEndpointUrl = Readonly<Record<string, unknown>>

/**
 * Parameters to request a JSON Web Token from the Authorization Service of a server
 * (OPC 10000-6 §6.5.2.2, Table 55).
 */
export class IssuerConfiguration{
    /** Reads the parameters from the parsed JSON object in `UserTokenPolicy.issuerEndpointUrl`. */
    public static newFrom(issuerEndpointUrl: IssuerEndpointUrl): IssuerConfiguration {
        // The specification uses the prefix 'ua:'. Earlier versions of this library expected 'ua.'.
        const read = <T>(name: string): T =>
            (issuerEndpointUrl[`ua:${name}`] ?? issuerEndpointUrl[`ua.${name}`]) as T;
        return new IssuerConfiguration(
            read('resourceId'),
            read('authorityUrl'),
            read('authorityProfileUri'),
            read('tokenEndpoint'),
            read('authorizationEndpoint'),
            read('requestTypes'),
            read('scopes')
        );
    }
    
    constructor(
        public resourceId: string,
        public authorityUrl: string,
        public authorityProfileUri: string,
        public tokenEndpoint: string,
        public authorizationEndpoint: string,
        public requestTypes: string[],
        public scopes: string[]
    ){
        
    }
}
