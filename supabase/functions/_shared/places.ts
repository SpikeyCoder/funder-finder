const STATES = new Map(Object.entries({
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
  NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
  NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  PR: 'Puerto Rico', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas',
  UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
}));

/** A state's name, from its code or as it is. */
const stateName = (state: string) => STATES.get(state.toUpperCase()) ?? state;

/** projects.location_scope in words: "King County, Washington; Oregon". */
export function placesInWords(scope: Array<{ state?: string; county?: string }> | null | undefined): string {
  return (Array.isArray(scope) ? scope : []).map((place) => {
    const state = place?.state?.trim() || '';
    const county = place?.county?.trim() || '';
    return [
      county && (/ (county|parish|borough)$/i.test(county) ? county : `${county} County`),
      stateName(state),
    ].filter(Boolean).join(', ');
  }).filter(Boolean).join('; ');
}

/** Whether *text* names any of the places in "King County, Washington; Oregon", by the first part of each. State codes count as their names: "OR" is also a word. */
export function namesPlace(text: string, places: string): boolean {
  return places.split(';').map((place) => stateName(place.split(',')[0].trim())).filter(Boolean).some((name) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu').test(text)
  );
}
