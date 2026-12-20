'use strict';

// Identical bounded credential screening before browser submission and at service ingress.
(function expose() {
    function invalid(message,code='invalid-contract') {
        throw Object.assign(new Error(message),{code});
    }
    function assertNoSecrets(value) {
        const seen = new Set();
        let count = 0;
        function visit(item, depth = 0) {
            if (++count > 300000 || depth > 50) invalid('Evidence exceeds validation limits', 'input-too-large');
            if (typeof item === 'string') {
                if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(item)
                    || /\bBearer\s+[A-Za-z0-9_.~+\/-]{12,}/i.test(item)
                    || /\bAKIA[A-Z0-9]{16}\b/.test(item)
                    || /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i.test(item)) invalid('Credential material must not enter product contracts', 'secret-input');
                if (/^\s*\{/.test(item) && /"(?:token|password|client-key-data|kubeconfig|users)"\s*:/.test(item)) {
                    try { visit(JSON.parse(item), depth + 1); }
                    catch (error) { if (error.code) throw error; }
                }
                return;
            }
            if (!item || typeof item !== 'object') return;
            if (seen.has(item)) invalid('Cyclic evidence is unsupported');
            seen.add(item);
            if (item.kind === 'Secret' || item.kind === 'SecretList'
                || (item.kind === 'Config' && Array.isArray(item.users) && Array.isArray(item.clusters))) {
                invalid('Secrets and kubeconfigs are not supported inventory', 'secret-input');
            }
            if (typeof item.name === 'string' && /(?:token|password|credential|api[_-]?key|secret)/i.test(item.name)
                && Object.hasOwn(item, 'value') && ![null, '', '[REDACTED]'].includes(item.value)) {
                invalid('Sensitive literal environment values must not be exported', 'secret-input');
            }
            for (const [key, child] of Object.entries(item)) {
                if (/^(?:token|password|passwd|client-key-data|client-certificate-data|certificate-authority-data|kubeconfig|apiKey|api_key|accessToken|refreshToken|authorization|credentials)$/i.test(key)
                    && child !== null && child !== '' && child !== '[REDACTED]') invalid('Credential fields must not be exported', 'secret-input');
                if (['__proto__', 'prototype', 'constructor'].includes(key)) invalid('Unsafe object property');
                visit(child, depth + 1);
            }
            seen.delete(item);
        }
        visit(value);
        return value;
    }
    if (typeof module !== 'undefined' && module.exports) module.exports={assertNoSecrets};
    else window.cloudProofInputGuard=Object.freeze({assertNoSecrets});
})();
