/* ============================================================
   SecureLock v2
   ============================================================ */

(() => {
    'use strict';

    /* ============================
       状態管理
    ============================ */

    const state = {
        enabled: false,
        stopped: false,
        lastReason: null,
        lastWolfx: new Map(),
        lastP2P: new Map(),
        originals: new Map(),
        dom: new Map(),
        interval: null,
        failures: 0
    };

    const requiredIds = [
        'map',
        'status',
        'earthquakePage',
        'eewPage',
        'EEWInfoOverlay',
        'EQInfoOverlay',
        'shakeDetectionToggle',
        'SecureLockDetectionToggle'
    ];

    const monitoredFunctions = [
        'handleP2P',
        'handleEEW',
        'handleJMAQuake',
        'updateEEWInfo',
        'drawWolfxForecast',
        'setTab'
    ];

    /* ============================
       スキーマ検証
    ============================ */

    const schemas = {
        p2p: d => {
            if (!Number.isInteger(d.code)) {
                return false;
            }

            if (![551, 554, 556].includes(d.code)) {
                return true;
            }

            if (d.code === 554) {
                return true;
            }

            if (d.code === 556 && d.cancelled === true) {
                return true;
            }

            return (
                d.earthquake !== null &&
                typeof d.earthquake === 'object' &&
                !Array.isArray(d.earthquake)
            );
        },

        wolfx: d => {
            if (d.type !== 'jma_eew') {
                return false;
            }

            if (
                d.EventID == null ||
                String(d.EventID).trim() === ''
            ) {
                return false;
            }

            const serial = Number(d.Serial);

            return (
                d.Serial != null &&
                Number.isInteger(serial) &&
                serial >= 0
            );
        }
    };

    /* ============================
       数値・座標検証
    ============================ */

    const finiteRange = (value, min, max) => (
        value == null ||
        (
            value !== '' &&
            Number.isFinite(Number(value)) &&
            Number(value) >= min &&
            Number(value) <= max
        )
    );

    function validWolfxCoordinate(value, min, max) {
        if (value == null) return true;

        const number = Number(value);

        if (!Number.isFinite(number)) {
            return false;
        }

        if (number === -200) {
            return true;
        }

        return number >= min && number <= max;
    }

    /* ============================
       異常報告・保護停止
    ============================ */

    function report(reason, serious = false) {
        state.lastReason = reason;
        console.warn('[SecureLock v2]', reason);

        if (serious) {
            state.stopped = true;
            state.enabled = false;
            updateToggle();

            console.error(
                '[SecureLock v2] 保護停止。ページの再読み込みで復旧してください。'
            );
        }
    }

    function updateToggle() {
        const element = document.getElementById(
            'SecureLockDetectionToggle'
        );

        if (element) {
            element.checked = state.enabled && !state.stopped;
        }
    }

    /* ============================
       DOM・関数の監視
    ============================ */

    function snapshot() {
        state.originals.clear();
        state.dom.clear();

        for (const name of monitoredFunctions) {
            const fn = window[name];

            if (typeof fn === 'function') {
                state.originals.set(name, fn);
            }
        }

        for (const id of requiredIds) {
            const element = document.getElementById(id);

            if (element) {
                state.dom.set(id, element);
            }
        }
    }

    function checkInternal() {
        if (!state.enabled || state.stopped) return;

        for (const [name, fn] of state.originals) {
            if (window[name] !== fn) {
                report('Function changed: ' + name, true);
                return;
            }
        }

        for (const [id, element] of state.dom) {
            if (
                document.getElementById(id) !== element ||
                !element.isConnected
            ) {
                report('DOM changed: ' + id, true);
                return;
            }
        }

        const toggle = document.getElementById(
            'SecureLockDetectionToggle'
        );

        // SecureLock本体の状態とトグルの状態を比較
        if (
            toggle &&
            toggle.checked !== state.enabled
        ) {
            report(
                'Unexpected toggle change',
                true
            );
        }
    }

    /* ============================
       データ整合性チェック
    ============================ */

    function crossCheck(type, data) {
        if (type === 'wolfx') {
            const id = String(data.EventID);
            const serial = Number(data.Serial);
            const last = state.lastWolfx.get(id);

            if (last != null && serial < last) {
                return false;
            }

            // 座標・深さ・マグニチュードを先に検証
            if (
                !validWolfxCoordinate(data.Latitude, -90, 90) ||
                !validWolfxCoordinate(data.Longitude, -180, 180) ||
                !finiteRange(data.Depth, -1, 700) ||
                !finiteRange(data.Magnitude, -1, 10)
            ) {
                return false;
            }

            // すべての検証に成功した報数だけを記録
            state.lastWolfx.set(
                id,
                Math.max(last ?? serial, serial)
            );

            if (state.lastWolfx.size > 200) {
                state.lastWolfx.delete(
                    state.lastWolfx.keys().next().value
                );
            }
        } else if (type === 'p2p') {
            const hypocenter = data.earthquake?.hypocenter;

            if (
                hypocenter &&
                (
                    !finiteRange(hypocenter.latitude, -90, 90) ||
                    !finiteRange(hypocenter.longitude, -180, 180) ||
                    !finiteRange(hypocenter.depth, -1, 700) ||
                    !finiteRange(hypocenter.magnitude, -1, 10)
                )
            ) {
                return false;
            }

            if (data.id != null) {
                state.lastP2P.set(String(data.id), Date.now());

                if (state.lastP2P.size > 200) {
                    state.lastP2P.delete(
                        state.lastP2P.keys().next().value
                    );
                }
            }
        }

        return true;
    }

    /* ============================
       受信データ検証
    ============================ */

    function validate(type, data) {
        if (state.stopped) return false;
        if (!state.enabled) return true;

        if (
            !data ||
            typeof data !== 'object' ||
            Array.isArray(data)
        ) {
            report('Invalid ' + type + ' payload');
            return false;
        }

        const schema = schemas[type];

        if (!schema || !schema(data)) {
            report('Schema validation failed: ' + type);
            return false;
        }

        if (!crossCheck(type, data)) {
            report('Cross-check failed: ' + type);
            return false;
        }

        return true;
    }

    /* ============================
       保護のON/OFF
    ============================ */

    function setEnabled(value) {

        if (state.stopped) {
            updateToggle();
            return false;
        }

        const enabled = Boolean(value);

        // 先に内部状態を変更
        state.enabled = enabled;

        // トグル表示を同期
        updateToggle();

        if (state.enabled) {

            state.lastWolfx.clear();
            state.lastP2P.clear();

            snapshot();

            checkInternal();
        }

        console.info(
            '[SecureLock v2]',
            state.enabled ? 'ON' : 'OFF'
        );

        return true;
    }

    /* ============================
       SHA-512ファイル検証
    ============================ */

    async function verifyFileHash(url, expectedHex) {
        if (!state.enabled || state.stopped) return false;

        if (!/^[a-f0-9]{128}$/i.test(expectedHex)) {
            throw new Error(
                'SHA-512 expected hash must be 128 hex chars'
            );
        }

        const response = await fetch(url, {
            cache: 'no-store'
        });

        if (!response.ok) {
            throw new Error('HTTP ' + response.status);
        }

        const digest = await crypto.subtle.digest(
            'SHA-512',
            await response.arrayBuffer()
        );

        const actual = Array.from(
            new Uint8Array(digest),
            byte => byte.toString(16).padStart(2, '0')
        ).join('');

        if (actual.toLowerCase() !== expectedHex.toLowerCase()) {
            report('Hash mismatch: ' + url, true);
            return false;
        }

        return true;
    }

    /* ============================
       公開API・初期化
    ============================ */

    window.SecureLockV2 = Object.freeze({
        setEnabled,
        validate,
        verifyFileHash,
        getStatus: () => Object.freeze({
            enabled: state.enabled,
            stopped: state.stopped,
            lastReason: state.lastReason
        })
    });

    window.setSecureLockEnabled = setEnabled;
    window.secureValidate = validate;

    if (document.readyState === 'loading') {
        document.addEventListener(
            'DOMContentLoaded',
            updateToggle,
            { once: true }
        );
    } else {
        updateToggle();
    }

    state.interval = setInterval(checkInternal, 1500);
})();
