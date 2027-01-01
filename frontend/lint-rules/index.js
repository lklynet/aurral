import { noChainedTypeAssertion, noEmptyConditionalSpread } from "./anti-slop-rules.js";
import { noFixedWait } from "./fixed-wait-rule.js";
import { noDirectMetadataUrl } from "./metadata-url-rule.js";
import { noNativeTooltipRules } from "./native-tooltip-rules.js";
import { sharedControlRules } from "./shared-control-rules.js";
import { sharedWidgetRule } from "./shared-widget-rule.js";
import { singleMainRule } from "./single-main-rule.js";
import {
  noBackdropBlurStyle,
  noHardCodedStyleColor,
  noUndefinedStyleToken,
} from "./ui-style-rules.js";

export default {
  meta: { name: "aurral" },
  rules: {
    "no-hard-coded-style-color": noHardCodedStyleColor,
    "no-undefined-style-token": noUndefinedStyleToken,
    "no-backdrop-blur-style": noBackdropBlurStyle,
    "shared-control-patterns": sharedControlRules,
    "shared-widgets": sharedWidgetRule,
    "no-native-tooltip": noNativeTooltipRules,
    "single-main": singleMainRule,
    "no-empty-conditional-spread": noEmptyConditionalSpread,
    "no-chained-type-assertion": noChainedTypeAssertion,
    "no-direct-metadata-url": noDirectMetadataUrl,
    "no-fixed-wait": noFixedWait,
  },
};
