/** A text cell of a CSV file, which a spreadsheet shows as it was typed. */
export const cell = (text: string | null | undefined) =>
  `"${(text ?? "").replace(/^(?=[=+\-@\t\r])/, "'").replace(/"/g, '""')}"`;
