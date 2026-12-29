const NodeHelper = require("node_helper");

module.exports = NodeHelper.create({
    start: function () {
        this.config = {};
        this.isFetching = false; // Lock-Variable

        setTimeout(() => {
            console.log("MagicMirror is ready. Fetching ShellyPV status...");
            this.fetchShellyPVStatus();
        }, 15000); // Delay to ensure MagicMirror is fully loaded
    },

    socketNotificationReceived: function (notification, payload) {
        if (notification === "CONFIG") {
            this.config = payload;

            if (this.config.shellysPV && Array.isArray(this.config.shellysPV)) {
                console.log("Configuration received, fetching ShellyPV status...");
                this.fetchShellyPVStatus();
            }
        } else if (notification === "GET_SHELLYPV_STATUS") {
            this.fetchShellyPVStatus();
        }
    },

    fetchShellyPVStatus: async function () {
        // Verhindere parallele Ausführungen
        if (this.isFetching) {
            console.log("⚠️ Fetch already in progress, skipping...");
            return;
        }

        this.isFetching = true; // Lock setzen

        const results = [];

        if (!this.config.shellysPV || !Array.isArray(this.config.shellysPV)) {
            console.error("No valid shellysPV configuration found or 'shellysPV' is not an array.");
            this.isFetching = false; // Lock freigeben
            return;
        }

        console.log(`Fetching status for ${this.config.shellysPV.length} Shelly devices...`);

        try {
            // Mehrere Einträge dürfen dieselbe ID nutzen (verschiedene Kanäle)
            const normalizeId = id => String(id).toLowerCase();
            const ids = [
                ...new Set(this.config.shellysPV.map(s => normalizeId(s.id)))
            ];
            const states = new Map();
            const batchSize = 10; // Maximum der Shelly API pro Anfrage

            for (let i = 0; i < ids.length; i += batchSize) {
                if (i > 0) {
                    await new Promise(resolve => setTimeout(resolve, 3000));
                }
                const devices = await this.fetchShellyBatch(ids.slice(i, i + batchSize));
                devices.forEach(d => states.set(normalizeId(d.id), d));
            }

            for (const shellyPV of this.config.shellysPV) {
                const device = states.get(normalizeId(shellyPV.id));
                let isOn = false;
                let power = null;

                if (device?.online && device.status) {
                    ({ isOn, power } = this.parseStatus(device.status, shellyPV.ch));
                    console.log(`✓ Successfully fetched ${shellyPV.name}: ${power !== null ? power + 'W' : 'No power data'}, Status: ${isOn ? 'ON' : 'OFF'}`);
                } else {
                    const reason = !device
                        ? "no data received"
                        : !device.online
                            ? "device is offline"
                            : "no status data";
                    console.warn(`✗ ${shellyPV.name}: ${reason}`);
                }

                results.push({
                    name: shellyPV.name,
                    isOn: isOn,
                    power: power,
                    statusClass: isOn ? 'on' : 'off', // Dynamically set status class
                });
            }

            console.log(`✅ Completed fetching all ${results.length} devices. Sending update...`);
            this.sendSocketNotification("SHELLYPV_STATUS_UPDATE", results);

        } catch (error) {
            if (error.rateLimit) {
                // Kein Update senden: die Anzeige behält die letzten Werte
                console.error("✗ Rate limit hit - no more retries, keeping previous values");
            } else {
                console.error("Unexpected error in fetchShellyPVStatus:", error);
            }
        } finally {
            this.isFetching = false; // Lock immer freigeben
        }
    },

    fetchShellyBatch: async function (ids) {
        const maxRetries = 4;

        for (let retryCount = 0; ; retryCount++) {
            try {
                return await this.requestShellyStates(
                    this.config.serverUri,
                    this.config.authKey,
                    ids
                );
            } catch (error) {
                if (error.rateLimit && retryCount < maxRetries) {
                    // Zufällige Wartezeit, damit Module mit demselben Key
                    // nicht immer wieder gleichzeitig anfragen
                    const wait = (2000 + Math.random() * 3000) * (retryCount + 1);
                    console.log(
                        `Rate limit hit, retry ${retryCount + 1}/${maxRetries} in ${(wait / 1000).toFixed(1)} seconds...`
                    );
                    await new Promise(r => setTimeout(r, wait));
                    continue;
                }
                if (error.rateLimit) throw error;

                console.error(
                    "✗ Error fetching Shelly status:",
                    error.message || error
                );
                return [];
            }
        }
    },

    // Shelly Cloud Control API v2: liest den Status von bis zu 10 Geräten
    // https://shelly-api-docs.shelly.cloud/cloud-control-api/communication-v2
    requestShellyStates: async function (serverUri, authKey, ids) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);

        try {
            const response = await fetch(
                `${serverUri.replace(/\/+$/, "")}/v2/devices/api/get?auth_key=${encodeURIComponent(authKey)}`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        ids,
                        select: ["status"],
                        pick: {
                            status: ["relays", "meters", "lights", "switch:0", "pm1:0", "em:0"]
                        }
                    }),
                    signal: controller.signal
                }
            );

            const text = await response.text();

            if (!response.ok) {
                const error = new Error(
                    `HTTP error ${response.status}: ${text.slice(0, 200)}`
                );
                // Shelly meldet zu viele Anfragen als 429 oder als 401 "max_req"
                error.rateLimit =
                    response.status === 429 || text.includes("max_req");
                throw error;
            }

            const devices = JSON.parse(text);
            if (!Array.isArray(devices)) {
                throw new Error("Unexpected response from Shelly Cloud");
            }
            return devices;
        } catch (error) {
            if (error.name === "AbortError") {
                throw new Error("Request timed out");
            }
            throw error;
        } finally {
            clearTimeout(timeout);
        }
    },

    parseStatus: function (data, ch) {
        let isOn = false;
        let power = null;

        // Relay-based devices (Gen 1)
        if (data.relays) {
            const channel = parseInt(ch || 0, 10);
            isOn = data.relays[channel]?.ison || false;
            power = data.meters?.[channel]?.power;
        }
        // pm1:0 devices (e.g. PM Mini Gen 3)
        else if (data["pm1:0"]) {
            isOn = true; // Assume true if data exists for the device
            power = data["pm1:0"].apower;
        }
        // switch:0 devices (Plus/Pro/Gen 3 relays and plugs)
        else if (data["switch:0"]) {
            isOn = data["switch:0"].output || false;
            power = data["switch:0"].apower;
        }
        // RGB devices (lights array)
        else if (data.lights) {
            isOn = data.lights[0]?.ison || false; // Assume single channel
            power = data.meters?.[0]?.power;
        }
        // em:0 devices (Pro 3EM)
        else if (data["em:0"]) {
            isOn = true;
            power = data["em:0"].total_act_power;
        }

        return { isOn, power: power ?? null };
    },
});
