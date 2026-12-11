const MINT_FILE = "packages/kernel/src/domain/authorization-capability.ts";

function filenameOf(context) {
  const filename = context.filename ?? "";
  return String(filename).replaceAll("\\", "/");
}

function mentionsAuthorizedCapability(node) {
  if (!node || typeof node !== "object") return false;
  if (node.type === "Identifier" && node.name === "AuthorizedCapability") return true;
  for (const key of Object.keys(node)) {
    if (key === "parent") continue;
    const value = node[key];
    if (Array.isArray(value)) {
      if (value.some((entry) => mentionsAuthorizedCapability(entry))) return true;
    } else if (value && typeof value === "object" && typeof value.type === "string") {
      if (mentionsAuthorizedCapability(value)) return true;
    }
  }
  return false;
}

function reportCapabilityCast(context, node) {
  context.report({ node, messageId: "cast" });
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Forbid casting a value to AuthorizedCapability outside the mint module.",
    },
    schema: [],
    messages: {
      cast: "Do not cast to AuthorizedCapability. Mint the token in authorization-capability.ts.",
    },
  },
  create(context) {
    if (filenameOf(context).endsWith(MINT_FILE)) return {};
    return {
      TSAsExpression(node) {
        if (mentionsAuthorizedCapability(node.typeAnnotation)) {
          reportCapabilityCast(context, node);
          return;
        }
        const parent = node.parent;
        if (
          parent &&
          (parent.type === "TSAsExpression" || parent.type === "TSTypeAssertion") &&
          mentionsAuthorizedCapability(parent.typeAnnotation)
        )
          reportCapabilityCast(context, node);
      },
      TSTypeAssertion(node) {
        if (mentionsAuthorizedCapability(node.typeAnnotation)) reportCapabilityCast(context, node);
      },
    };
  },
};
