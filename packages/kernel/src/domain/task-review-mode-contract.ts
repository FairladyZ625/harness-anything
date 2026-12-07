import type { OntologyJudgmentDeclaration } from "./ontology-source.ts";

export const taskReviewModeJudgments = [
  {
    id: "reviewModeValidation",
    symbol: "packages/kernel/src/domain/review.ts#validateReviewModeFields",
    inputs: ["Review/v1 reviewMode and reviewModeReason"],
    output: "ContractValidationIssue[]",
    failureCodes: ["invalid_contract"],
    explain:
      "Review mode is optional for historical records, valid modes are enumerated, and fallback reasons belong only to full reviews.",
    consumers: ["packages/kernel/src/domain/review.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/review.ts#validateReviewModeFields:8894aad7eec83ed1d11f2507b51b24ce",
        route: "Review/v1 field validation",
      },
    ],
  },
  {
    id: "reviewReceiptModeValidation",
    symbol: "packages/kernel/src/domain/receipt-domain-registry.ts#validateReviewReceiptModeFields",
    inputs: ["review receipt reviewMode and fallback reason"],
    output: "ContractValidationIssue[]",
    failureCodes: ["invalid_contract"],
    explain: "Review receipt modes are enumerated and fallback reasons are permitted only for full reviews.",
    consumers: ["packages/kernel/src/domain/receipt-domain-registry.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/receipt-domain-registry.ts#validateReviewReceiptModeFields:e9ee8fdceae20781b36c4b3753d5c127",
        route: "review receipt field validation",
      },
    ],
  },
  {
    id: "reviewRecordValidation",
    symbol: "packages/kernel/src/domain/review.ts#validateReviewV1",
    inputs: ["Review/v1 persisted record"],
    output: "ContractValidationIssue[]",
    failureCodes: ["invalid_contract", "invalid_review"],
    explain: "Review records retain historical optional fields while validating their current typed contract.",
    consumers: ["packages/kernel/src/domain/review.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/review.ts#validateReviewV1:3eb4a53c78e6d6020af8cc55fe2c21c8",
        route: "Review/v1 persisted record validation",
      },
    ],
  },
  {
    id: "writeReceiptValidation",
    symbol: "packages/kernel/src/domain/receipt-domain-registry.ts#validateWriteReceipt",
    inputs: ["durable write receipt"],
    output: "string[]",
    failureCodes: ["invalid_contract"],
    explain: "Write receipts are validated against their durable public schema and acceptance proof.",
    consumers: ["packages/kernel/src/domain/write-chain.contract.ts"],
    sources: [
      {
        candidateId:
          "judgment:packages/kernel:packages/kernel/src/domain/receipt-domain-registry.ts#validateWriteReceipt:d2df7b225c41b7a31fdbd70663a036e5",
        route: "write-chain receipt acceptance",
      },
    ],
  },
] as const satisfies readonly OntologyJudgmentDeclaration[];
