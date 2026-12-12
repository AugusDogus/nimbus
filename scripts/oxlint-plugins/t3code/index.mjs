import { definePlugin } from "@oxlint/plugins";

import namespaceNodeImports from "./rules/namespace-node-imports.mjs";
import noDomTestEnvironment from "./rules/no-dom-test-environment.mjs";
import noEmDashCopy from "./rules/no-em-dash-copy.mjs";
import noFrameWaitsInBrowserTests from "./rules/no-frame-waits-in-browser-tests.mjs";
import noGlobalProcessRuntime from "./rules/no-global-process-runtime.mjs";
import noHooklessUseFunction from "./rules/no-hookless-use-function.mjs";
import noInlineSchemaCompile from "./rules/no-inline-schema-compile.mjs";
import noManualEffectRuntimeInTests from "./rules/no-manual-effect-runtime-in-tests.mjs";
import noMockSoupInTests from "./rules/no-mock-soup-in-tests.mjs";
import noNativeTitleTooltip from "./rules/no-native-title-tooltip.mjs";
import noPollingLoopInTests from "./rules/no-polling-loop-in-tests.mjs";
import noRealTimeWaitInTests from "./rules/no-real-time-wait-in-tests.mjs";
import noTestInLoop from "./rules/no-test-in-loop.mjs";
import noTestTimeoutOrUnreasonedSkip from "./rules/no-test-timeout-or-unreasoned-skip.mjs";
import noUnboundedRetry from "./rules/no-unbounded-retry.mjs";
import noUnscopedHas from "./rules/no-unscoped-has.mjs";
import noWallClockInTests from "./rules/no-wall-clock-in-tests.mjs";
import preferCatchTags from "./rules/prefer-catch-tags.mjs";
import preferEffectFn from "./rules/prefer-effect-fn.mjs";
import preferRedactedConfig from "./rules/prefer-redacted-config.mjs";
import requireErrorCause from "./rules/require-error-cause.mjs";
import requireSuppressionReason from "./rules/require-suppression-reason.mjs";

export default definePlugin({
  meta: {
    name: "t3code",
  },
  rules: {
    "namespace-node-imports": namespaceNodeImports,
    "no-dom-test-environment": noDomTestEnvironment,
    "no-em-dash-copy": noEmDashCopy,
    "no-frame-waits-in-browser-tests": noFrameWaitsInBrowserTests,
    "no-global-process-runtime": noGlobalProcessRuntime,
    "no-hookless-use-function": noHooklessUseFunction,
    "no-inline-schema-compile": noInlineSchemaCompile,
    "no-manual-effect-runtime-in-tests": noManualEffectRuntimeInTests,
    "no-mock-soup-in-tests": noMockSoupInTests,
    "no-native-title-tooltip": noNativeTitleTooltip,
    "no-polling-loop-in-tests": noPollingLoopInTests,
    "no-real-time-wait-in-tests": noRealTimeWaitInTests,
    "no-test-in-loop": noTestInLoop,
    "no-test-timeout-or-unreasoned-skip": noTestTimeoutOrUnreasonedSkip,
    "no-unbounded-retry": noUnboundedRetry,
    "no-unscoped-has": noUnscopedHas,
    "no-wall-clock-in-tests": noWallClockInTests,
    "prefer-catch-tags": preferCatchTags,
    "prefer-effect-fn": preferEffectFn,
    "prefer-redacted-config": preferRedactedConfig,
    "require-error-cause": requireErrorCause,
    "require-suppression-reason": requireSuppressionReason,
  },
});
