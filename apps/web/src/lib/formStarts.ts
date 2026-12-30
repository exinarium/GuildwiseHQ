/** Where the answers of a form submission are listed: the form's Share tab, at that submission. */
export const submissionLink = (formId: string, submissionId: string): string =>
  `/forms/${formId}?tab=share&submission=${submissionId}`;
