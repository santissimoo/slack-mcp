import { always } from "apps/operations/approval";

export type Profile = {
  signatureOwner: string;
  descriptions: Record<string, string>;
  instructions: string;
  watchesUrl: string;
  issueBase?: string;
  issuePrefixes?: string[];
};

export const profile: Profile | null = null;
export const approval = { approval: always() };
