// Made up, and put together here so that no scanner takes this file for a leak. Each one contains
// MARK, so a search for that also finds one that was only partly removed.
export const MARK = "LEAK7";
const filler = (length: number) => `${MARK}aB3dE5`.repeat(20).slice(0, length);

const keyBody = Array.from({ length: 4 }, () => filler(64)).join("\n");
const pem = (kind: string) =>
  [`-----BEGIN ${kind}PRIVATE `, `KEY-----\n${keyBody}\n-----END ${kind}PRIVATE `, "KEY-----"].join(
    "",
  );

/** One of each kind, as `[text around it, the secret]` where the text has `@@` for the secret. */
export const secrets: Record<string, [around: string, secret: string]> = {
  "a GitHub token": ["token is @@.", ["ghp", filler(36)].join("_")],
  "a GitHub app token": ["@@", ["ghs", `12_${filler(60)}.${filler(60)}`].join("_")],
  "a fine-grained GitHub token": ["@@", ["github", "pat", filler(60)].join("_")],
  "a GitLab token": ["@@", ["glpat", filler(20)].join("-")],
  "an Anthropic key": ["use @@ please", ["sk", "ant", "api03", filler(90)].join("-")],
  "an OpenAI key": ["(@@)", ["sk", "proj", filler(60)].join("-")],
  "an older OpenAI key": ["escaped\\n@@", ["sk", filler(48)].join("-")],
  "a Hugging Face token": ["@@", ["hf", filler(34)].join("_")],
  "an AWS key id": ["id @@,", ["AK", "IA", `${MARK}QWERTYUIOPA`].join("")],
  "an AWS secret": ["aws_secret_access_key = @@", filler(40)],
  "a Google key": ["?key=@@&x=1", ["AI", "za", filler(35)].join("")],
  "a Slack token": ["@@", ["xoxb", "123", filler(24)].join("-")],
  "a Slack webhook": ["https://hooks.slack.com/services/@@", `T000/B000/${filler(24)}`],
  "a Stripe key": ["@@", ["sk", "live", filler(24)].join("_")],
  "a SendGrid key": ["@@", ["SG", filler(22), filler(43)].join(".")],
  "an npm token": ["//registry/:_authToken=@@", ["npm", filler(36)].join("_")],
  "a signed token": ["cookie=@@;", [`eyJ${filler(20)}`, `eyJ${filler(40)}`, filler(43)].join(".")],
  "a password in a URL": ["postgres://app:@@@db.example.com/app", MARK],
  "a bearer token": ["Authorization: Bearer @@", filler(12)],
  "a bearer token in a sentence": ["send bearer @@ with it", filler(30)],
  "a key in a header": ['"x-api-key": "@@"', filler(32)],
  "a variable": ["DB_PASSWORD=@@\nPORT=3000", filler(9)],
  "a password in lower case": ["password=@@ and more", filler(13)],
  "a password of digits and marks": ["Password: @@", `12-${MARK}-34`],
  "a client secret": ["client_secret=@@ in the form", filler(24)],
  "a key in JSON": ['{"api_key": "@@", "n": 1}', filler(24)],
  "a key in mixed case": ["apiKey: '@@',", filler(24)],
  "what the AWS CLI prints": ['"SecretAccessKey": "@@",', filler(40)],
  "a name with more after it": ["SECRET_KEY_BASE=@@", filler(64)],
  "a variable in colour": ["API_TOKEN: \x1b[32m'@@'\x1b[39m", filler(18)],
  "a signed token in colour": [
    "\x1b[1;32m@@\x1b[0m",
    [`eyJ${filler(20)}`, `eyJ${filler(40)}`, filler(43)].join("."),
  ],
  "a basic header": ["Authorization: Basic @@", `dXNlcjpw${MARK}`],
  "a password with an accent": ["DB_PASSWORD=@@", `Voilà2024${MARK}`],
  "a password with an accent in a URL": ["postgres://app:@@@db/app", `pàss${MARK}`],
  "a variable in JSON": ['{"SERVICE_API_KEY": "@@"}', filler(24)],
  "a private key": ["key:\n@@\ndone", pem("RSA ")],
  "a private key in JSON": ['{"key":"@@"}', pem("").replaceAll("\n", "\\n")],
  "a private key that was cut off": ["@@", pem("").slice(0, 150)],
};

/** All of them in one text. */
export const everySecret = Object.values(secrets)
  .map(([around, secret]) => around.replace("@@", secret))
  .join("\n");
