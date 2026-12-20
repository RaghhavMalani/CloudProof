'use strict';

// Age limits in milliseconds are inclusive. The first stale instant is limit + 1.
(function expose() {
    const limits = Object.freeze({ placement: 300000, staging: 900000, history: 900000 });
    if (typeof module !== 'undefined' && module.exports) module.exports = limits;
    else window.cloudProofFreshness = limits;
})();
