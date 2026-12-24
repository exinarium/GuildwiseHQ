/** Two options and one recommended: what an agent's question needs so the owner can answer it without typing. */
export const twoOptions = () => ({ options: ['Yes, go on', 'No, stop'], recommend: 0 });

/** The same for a Desk item seeded directly as an event: two stored options and the recommended one. */
export const twoStoredOptions = () => ({
  options: [
    { id: 'o0', label: 'Yes, go on' },
    { id: 'o1', label: 'No, stop' },
  ],
  recommendation: 'o0',
});
