export const MANUAL_VERIFICATION_POLICY = {
  zh: "用 Harness 能执行的测试或正常功能入口实测来核验交付。仅需在用户设备安装 App、操作真机或由人亲自确认的额外验证，作为待人工复测备注，不列入必需验收项，不因此补跑或升级。仍需兑现用户明确要求的可执行验证；实际交付、部署、修复或明确规定的人工签核未完成时，保留相应缺口。",
  en: "Verify delivery with tests or normal entry points the harness can exercise. Additional checks that require installing an app on a user's device, operating a physical device, or personal confirmation belong in a manual follow-up note. Do not require the harness to complete them, count them as gaps, or retry for them. Keep explicitly requested executable checks mandatory, and retain gaps for incomplete delivery, deployment, fixes, or an explicit human sign-off gate.",
};

const VERIFY = /验收|验证|测试|实测|试用|复测|检查|读回|确认|签核|核验|走查|体验|复现|\b(?:test\w*|verif\w*|check\w*|confirm\w*|validat\w*|sign[- ]?off|retest\w*|readback|acceptance)\b/i;
const DEVICE = /真机|实体设备|(?:用户|你的?|我的?|本人)(?:的|侧)?(?:设备|手机|Android)|\b(?:iPhone|iPad)\b|(?:安装|装上|装好|装)\s*(?:(?:新版|新版本|iOS|Android)\s*)*(?:App|应用|客户端|IPA|APK)|(?:App|应用|客户端|IPA|APK)\s*(?:安装后|装好后)|\b(?:physical (?:\w+ )?device|real (?:device|hardware)|on[- ]device|(?:user['’]s|your|my|customer['’]s) (?:device|phone)|install(?:ing|ed)? (?:the |an? |new |updated )*(?:app|client|IPA|APK))\b/i;
const HUMAN = /(?:人工|用户|本人|人类)(?:亲自|本人|手动|侧|操作)?\s*(?:确认|复测|实测|测试|验收|验证|试用|核验|签核)|\b(?:manual|human|personal|user)[- ](?:testing|verification|validation|confirmation|retest|check|sign[- ]?off|acceptance)\b|\b(?:user|human) (?:must |to )?(?:manually )?(?:confirm|verify|retest|test|sign off)\b/i;
const DEVICE_INSTALL = /(?:真机|实体设备|iPhone|iPad|用户(?:的|侧)?设备).{0,20}(?:安装|装上|装好)|(?:安装|装上|装好).{0,35}(?:真机|实体设备|iPhone|iPad|用户(?:的|侧)?设备)|\binstall\w*.{0,45}\b(?:iPhone|iPad|physical device|user['’]s device)\b/i;
const DEVICE_ACCESS = /(?:解锁|直连|改接|连接|数据线|线缆|信任(?:提示|此电脑)|USB|Finder|Bonjour|usbmuxd|devicectl)|\b(?:unlock|connect|cable|pairing|trust this (?:device|computer))\b/i;
const APPROVAL = /审批|授权|批准|许可|放行|凭据|登录|验证码|\b(?:approval|permission|authorization|credentials?|login|MFA|CAPTCHA)\b/i;
const DELIVERY = /(?:未|无法|不能|失败|缺少|需要|仍需|待)(?:能|实际|完成|正式|生产|线上|正式环境|发布)?\s*(?:部署|上线|发布|重启|生效|修复|实现|交付|构建|编译|签名|打包)|(?:部署|上线|发布|重启|修复|实现|交付|构建|编译|打包|签名)(?:未|仍未|尚未|失败|受阻)|\b(?:not (?:deployed|implemented|fixed|delivered|released|built|signed)|missing (?:build|artifact|deliverable)|(?:deployment|release|build|delivery) (?:is )?(?:pending|missing|failed|blocked))\b/i;
const REQUIRED_WORK = /(?:回归测试|单元测试|集成测试|模拟器|网页入口|网页端|接口|服务端|后端|数据差额|核心目标|核心需求|仍有(?:错误|缺陷|缺口)|仍(?:然)?(?:失败|报错|崩溃)|(?:验证|测试|复测|实测)(?:结果)?(?:已|仍|尚)?(?:失败|报错|未通过|不通过))|\b(?:regression tests?|unit tests?|integration tests?|simulator|emulator|web entry point|backend|server[- ]side|API|core (?:goal|requirement)|still (?:fails?|broken|crashes?)|(?:tests?|verification) (?:has |have )?failed)\b/i;
const REQUIRED = /必须|一定要|务必|要求|指定|需要|请(?:在|用|通过|让|由|进行|安装)|(?:才算|方可|才可|才能)(?:完成|通过|交付|发布|上线|验收)|\b(?:must|mandatory|required|requires?|only after|please (?:test|verify|confirm|check|validate|install))\b/i;
const OPTIONAL = /不(?:再)?(?:必|需|用|要求|强制)|无需|不要|可选|待我|我来|我会|由我|留给我|\b(?:optional|not required|no need|do not require|I will)\b/i;
const PENDING = /尚待|待|未|需要|缺少|无法|剩余|主要缺口|仍需|另行|留给|需用户|\b(?:pending|missing|not yet|unverified|unavailable|remaining|still needs?|requires?|deferred|await\w*)\b/i;

export function splitVerificationSummary(summary) {
  return String(summary || "").split(/(?:[。！？；;\n]+|[.!?](?=\s|$))/).map((clause) => clause.trim()).filter(Boolean);
}

function verificationKind(text) {
  if (DEVICE_INSTALL.test(text)) return "device";
  if (!VERIFY.test(text)) return "";
  if (DEVICE.test(text)) return "device";
  if (HUMAN.test(text)) return "human";
  return "";
}

function manualVerificationKinds(text) {
  const clauses = splitVerificationSummary(text);
  const kinds = clauses.map(verificationKind).filter(Boolean);
  const deviceCheck = kinds.includes("device");
  if (clauses.some((clause) => APPROVAL.test(clause) || DELIVERY.test(clause) || REQUIRED_WORK.test(clause) ||
      (!verificationKind(clause) && !(deviceCheck && DEVICE_ACCESS.test(clause))))) return [];
  return kinds;
}

function explicitlyRequires(kinds, userPrompt) {
  return splitVerificationSummary(userPrompt).some((clause) =>
    kinds.includes(verificationKind(clause)) && REQUIRED.test(clause) && !OPTIONAL.test(clause));
}

export function manualVerificationOnly(text, userPrompt = "") {
  const kinds = manualVerificationKinds(text);
  return kinds.length > 0 && !explicitlyRequires(kinds, userPrompt);
}

export function explicitManualVerificationGate(text, userPrompt) {
  return explicitlyRequires(manualVerificationKinds(text), userPrompt);
}

export function pendingManualVerification(text, userPrompt) {
  return PENDING.test(text) && manualVerificationOnly(text, userPrompt);
}

export function reviewManualVerification(gaps, summary, userPrompt) {
  const clauses = splitVerificationSummary(summary);
  const pending = clauses.filter((clause) => pendingManualVerification(clause, userPrompt));
  const blockingGaps = gaps.filter((gap) => !manualVerificationOnly(gap, userPrompt));
  const manualChecks = [...new Set(gaps.filter((gap) => manualVerificationOnly(gap, userPrompt)))];
  for (const clause of pending) {
    if (!manualChecks.some((check) => clause.includes(check))) manualChecks.push(clause);
  }
  const remaining = clauses.filter((clause) => !pending.includes(clause));
  const remainingSummary = pending.length ? remaining.join(/[\u3000-\u9fff]/.test(summary) ? "。" : ". ") : summary;
  const deliveryGaps = manualChecks.length ? remaining.filter((clause) => DELIVERY.test(clause)) : [];
  return { blockingGaps, manualChecks, remainingSummary, deliveryGaps, pendingInSummary: pending.length > 0 };
}
