import { Plugin } from "@opencode/plugin"

/**
 * OpenCode DeepSeek Pricing
 *
 * The data layer lives in the GUI half: it reads local OpenCode HTTP APIs
 * through Server.RequestAsync and never writes to the database or changes
 * native model pricing / USD display. This server entry only registers the
 * plugin so it can be loaded and listed as a normal OpenCode plugin.
 */
export default Plugin.define({
  id: "opencode-deepseek-pricing",
  async setup() {
    // Read-only plugin: no server hooks or RPC methods required.
  },
})
