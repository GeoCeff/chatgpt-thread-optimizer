(() => {
  const storageState = {};
  const storageListeners = new Set();
  const runtimeListeners = new Set();
  const chromeApi = globalThis.chrome || {};
  let tabMode = "connected";

  function clone(value) {
    if (value === undefined || value === null || typeof value !== "object") {
      return value;
    }

    return JSON.parse(JSON.stringify(value));
  }

  function readStorage(defaults) {
    if (defaults && typeof defaults === "object" && !Array.isArray(defaults)) {
      return {
        ...clone(defaults),
        ...clone(storageState)
      };
    }

    if (Array.isArray(defaults)) {
      return defaults.reduce((result, key) => {
        if (key in storageState) {
          result[key] = clone(storageState[key]);
        }

        return result;
      }, {});
    }

    return clone(storageState);
  }

  function sendRuntimeMessage(message) {
    return new Promise((resolve) => {
      for (const listener of runtimeListeners) {
        const handled = listener(message, { id: "demo" }, resolve);

        if (handled) {
          return;
        }
      }

      resolve(null);
    });
  }

  chromeApi.runtime = {
    onMessage: {
      addListener(listener) {
        runtimeListeners.add(listener);
      }
    }
  };

  chromeApi.storage = {
    sync: {
      get(defaults, callback) {
        const result = readStorage(defaults);

        if (typeof callback === "function") {
          callback(result);
          return;
        }

        return Promise.resolve(result);
      },
      set(values, callback) {
        const changes = {};

        Object.entries(values).forEach(([key, value]) => {
          changes[key] = {
            oldValue: clone(storageState[key]),
            newValue: clone(value)
          };
          storageState[key] = clone(value);
        });

        storageListeners.forEach((listener) => {
          listener(changes, "sync");
        });

        if (typeof callback === "function") {
          callback();
          return;
        }

        return Promise.resolve();
      }
    },
    onChanged: {
      addListener(listener) {
        storageListeners.add(listener);
      }
    }
  };

  chromeApi.tabs = {
    query() {
      if (tabMode === "permission") {
        return Promise.reject(new Error("Tab permission denied in synthetic demo."));
      }

      if (tabMode === "no-tab") {
        return Promise.resolve([]);
      }

      if (tabMode === "not-chatgpt") {
        return Promise.resolve([
          {
            id: 1,
            url: "https://example.com/synthetic-non-chatgpt-tab"
          }
        ]);
      }

      return Promise.resolve([
        {
          id: 1,
          url: "https://chatgpt.com/c/synthetic-demo-thread"
        }
      ]);
    },
    async sendMessage(_tabId, message) {
      if (tabMode === "needs-refresh") {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }

      if (tabMode === "permission") {
        throw new Error("Tab permission denied in synthetic demo.");
      }

      const response = await sendRuntimeMessage(message);

      if (tabMode === "no-stats") {
        return response ? { settings: response.settings, paused: response.paused } : {};
      }

      return response;
    }
  };

  globalThis.chrome = chromeApi;

  globalThis.__cglfDemo = {
    sendRuntimeMessage,
    setTabMode(nextMode) {
      tabMode = nextMode || "connected";
    },
    getTabMode() {
      return tabMode;
    }
  };
})();
