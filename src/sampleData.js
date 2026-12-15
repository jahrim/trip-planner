export const CATEGORIES = [
  { id: 'sight', label: 'Sight', icon: '⛩️' },
  { id: 'museum', label: 'Museum', icon: '🏛️' },
  { id: 'nature', label: 'Nature', icon: '🌳' },
  { id: 'food', label: 'Food', icon: '🍜' },
  { id: 'cafe', label: 'Café', icon: '☕' },
  { id: 'shop', label: 'Shop', icon: '🛍️' },
  { id: 'activity', label: 'Activity', icon: '🎟️' },
  { id: 'stay', label: 'Stay', icon: '🏨' },
  { id: 'transit', label: 'Transit', icon: '🚆' },
];

// 12 colors excluding amber/gold (reserved for Today highlighting)
export const GROUP_COLORS = [
  '#4f46e5', '#e11d48', '#0d9488', '#9333ea', '#0284c7', '#16a34a',
  '#db2777', '#2563eb', '#0891b2', '#65a30d', '#7c3aed', '#dc2626',
];

const UNASSIGNED_COLOR = '#64748b';

export function pickNextGroupColor(groups) {
  const counts = new Map(GROUP_COLORS.map((c) => [c, 0]));
  for (const g of groups || []) if (counts.has(g.color)) counts.set(g.color, counts.get(g.color) + 1);
  return GROUP_COLORS.reduce((best, c) => (counts.get(c) < counts.get(best) ? c : best), GROUP_COLORS[0]);
}

export const getCategory = (id) => CATEGORIES.find((c) => c.id === id) || CATEGORIES[0];

export function getGroupColor(groups, groupId) {
  const idx = groupId ? groups.findIndex((g) => g.id === groupId) : -1;
  return idx < 0 ? UNASSIGNED_COLOR : groups[idx].color || GROUP_COLORS[idx % GROUP_COLORS.length];
}

export const createEmptyTrip = (title = 'Trip') => ({
  title,
  center: { lat: 20, lng: 10, zoom: 2 },
  groups: [],
  places: [],
  expenses: [],
  updatedAt: Date.now(),
});
