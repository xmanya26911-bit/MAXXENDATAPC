export interface OfflineCityEntry {
  name: string;
  country: string;
  lat: number;
  lon: number;
}

const OFFLINE_CITIES: OfflineCityEntry[] = [
  // India — Metros, Hubs & Popular Travel Spots
  { name: 'Mumbai', country: 'India', lat: 19.076, lon: 72.8777 },
  { name: 'Delhi', country: 'India', lat: 28.6139, lon: 77.209 },
  { name: 'Bengaluru', country: 'India', lat: 12.9716, lon: 77.5946 },
  { name: 'Hyderabad', country: 'India', lat: 17.385, lon: 78.4867 },
  { name: 'Chennai', country: 'India', lat: 13.0827, lon: 80.2707 },
  { name: 'Kolkata', country: 'India', lat: 22.5726, lon: 88.3639 },
  { name: 'Pune', country: 'India', lat: 18.5204, lon: 73.8567 },
  { name: 'Ahmedabad', country: 'India', lat: 23.0225, lon: 72.5714 },
  { name: 'Jaipur', country: 'India', lat: 26.9124, lon: 75.7873 },
  { name: 'Udaipur', country: 'India', lat: 24.5854, lon: 73.7125 },
  { name: 'Jodhpur', country: 'India', lat: 26.2389, lon: 73.0243 },
  { name: 'Jaisalmer', country: 'India', lat: 26.9157, lon: 70.9083 },
  { name: 'Goa', country: 'India', lat: 15.2993, lon: 74.124 },
  { name: 'Panaji', country: 'India', lat: 15.4909, lon: 73.8278 },
  { name: 'Manali', country: 'India', lat: 32.2432, lon: 77.1892 },
  { name: 'Shimla', country: 'India', lat: 31.1048, lon: 77.1734 },
  { name: 'Kasol', country: 'India', lat: 32.01, lon: 77.315 },
  { name: 'Dharamshala', country: 'India', lat: 32.219, lon: 76.3234 },
  { name: 'Leh', country: 'India', lat: 34.1526, lon: 77.5771 },
  { name: 'Srinagar', country: 'India', lat: 34.0837, lon: 74.7973 },
  { name: 'Gulmarg', country: 'India', lat: 34.0484, lon: 74.3805 },
  { name: 'Rishikesh', country: 'India', lat: 30.0869, lon: 78.2676 },
  { name: 'Dehradun', country: 'India', lat: 30.3165, lon: 78.0322 },
  { name: 'Mussoorie', country: 'India', lat: 30.4598, lon: 78.0644 },
  { name: 'Nainital', country: 'India', lat: 29.3919, lon: 79.4542 },
  { name: 'Agra', country: 'India', lat: 27.1767, lon: 78.0081 },
  { name: 'Varanasi', country: 'India', lat: 25.3176, lon: 82.9739 },
  { name: 'Lucknow', country: 'India', lat: 26.8467, lon: 80.9462 },
  { name: 'Chandigarh', country: 'India', lat: 30.7333, lon: 76.7794 },
  { name: 'Amritsar', country: 'India', lat: 31.634, lon: 74.8723 },
  { name: 'Kochi', country: 'India', lat: 9.9312, lon: 76.2673 },
  { name: 'Munnar', country: 'India', lat: 10.0889, lon: 77.0595 },
  { name: 'Alleppey', country: 'India', lat: 9.4981, lon: 76.3388 },
  { name: 'Ooty', country: 'India', lat: 11.4102, lon: 76.695 },
  { name: 'Coorg', country: 'India', lat: 12.3375, lon: 75.8069 },
  { name: 'Mysuru', country: 'India', lat: 12.2958, lon: 76.6394 },
  { name: 'Pondicherry', country: 'India', lat: 11.9416, lon: 79.8083 },
  { name: 'Hampi', country: 'India', lat: 15.335, lon: 76.46 },
  { name: 'Gokarna', country: 'India', lat: 14.5479, lon: 74.3188 },
  { name: 'Darjeeling', country: 'India', lat: 27.041, lon: 88.2663 },
  { name: 'Gangtok', country: 'India', lat: 27.3389, lon: 88.6065 },
  { name: 'Shillong', country: 'India', lat: 25.5788, lon: 91.8933 },
  { name: 'Guwahati', country: 'India', lat: 26.1445, lon: 91.7362 },
  { name: 'Lonavala', country: 'India', lat: 18.7557, lon: 73.4091 },
  { name: 'Mahabaleshwar', country: 'India', lat: 17.9307, lon: 73.6477 },
  { name: 'Alibaug', country: 'India', lat: 18.6414, lon: 72.8722 },
  { name: 'Surat', country: 'India', lat: 21.1702, lon: 72.8311 },
  { name: 'Vadodara', country: 'India', lat: 22.3072, lon: 73.1812 },
  { name: 'Indore', country: 'India', lat: 22.7196, lon: 75.8577 },
  { name: 'Bhopal', country: 'India', lat: 23.2599, lon: 77.4126 },
  { name: 'Nagpur', country: 'India', lat: 21.1458, lon: 79.0882 },
  { name: 'Visakhapatnam', country: 'India', lat: 17.6868, lon: 83.2185 },
  { name: 'Thiruvananthapuram', country: 'India', lat: 8.5241, lon: 76.9366 },
  { name: 'Coimbatore', country: 'India', lat: 11.0168, lon: 76.9558 },
  { name: 'Port Blair', country: 'India', lat: 11.6234, lon: 92.7265 },

  // Global Travel & Cities
  { name: 'Dubai', country: 'UAE', lat: 25.2048, lon: 55.2708 },
  { name: 'Abu Dhabi', country: 'UAE', lat: 24.4539, lon: 54.3773 },
  { name: 'Singapore', country: 'Singapore', lat: 1.3521, lon: 103.8198 },
  { name: 'Bangkok', country: 'Thailand', lat: 13.7563, lon: 100.5018 },
  { name: 'Phuket', country: 'Thailand', lat: 7.8804, lon: 98.3923 },
  { name: 'Bali', country: 'Indonesia', lat: -8.3405, lon: 115.092 },
  { name: 'Kuala Lumpur', country: 'Malaysia', lat: 3.139, lon: 101.6869 },
  { name: 'Tokyo', country: 'Japan', lat: 35.6762, lon: 139.6503 },
  { name: 'Kyoto', country: 'Japan', lat: 35.0116, lon: 135.7681 },
  { name: 'Osaka', country: 'Japan', lat: 34.6937, lon: 135.5023 },
  { name: 'Seoul', country: 'South Korea', lat: 37.5665, lon: 126.978 },
  { name: 'Hong Kong', country: 'China', lat: 22.3193, lon: 114.1694 },
  { name: 'London', country: 'UK', lat: 51.5074, lon: -0.1278 },
  { name: 'Paris', country: 'France', lat: 48.8566, lon: 2.3522 },
  { name: 'Nice', country: 'France', lat: 43.7102, lon: 7.262 },
  { name: 'Amsterdam', country: 'Netherlands', lat: 52.3676, lon: 4.9041 },
  { name: 'Berlin', country: 'Germany', lat: 52.52, lon: 13.405 },
  { name: 'Munich', country: 'Germany', lat: 48.1351, lon: 11.582 },
  { name: 'Zurich', country: 'Switzerland', lat: 47.3769, lon: 8.5417 },
  { name: 'Interlaken', country: 'Switzerland', lat: 46.6863, lon: 7.8632 },
  { name: 'Zermatt', country: 'Switzerland', lat: 46.0207, lon: 7.7491 },
  { name: 'Rome', country: 'Italy', lat: 41.9028, lon: 12.4964 },
  { name: 'Milan', country: 'Italy', lat: 45.4642, lon: 9.19 },
  { name: 'Venice', country: 'Italy', lat: 45.4408, lon: 12.3155 },
  { name: 'Barcelona', country: 'Spain', lat: 41.3874, lon: 2.1686 },
  { name: 'Madrid', country: 'Spain', lat: 40.4168, lon: -3.7038 },
  { name: 'Lisbon', country: 'Portugal', lat: 38.7223, lon: -9.1393 },
  { name: 'Istanbul', country: 'Turkey', lat: 41.0082, lon: 28.9784 },
  { name: 'Cairo', country: 'Egypt', lat: 30.0444, lon: 31.2357 },
  { name: 'Reykjavik', country: 'Iceland', lat: 64.1466, lon: -21.9426 },
  { name: 'New York', country: 'USA', lat: 40.7128, lon: -74.006 },
  { name: 'San Francisco', country: 'USA', lat: 37.7749, lon: -122.4194 },
  { name: 'Los Angeles', country: 'USA', lat: 34.0522, lon: -118.2437 },
  { name: 'Las Vegas', country: 'USA', lat: 36.1699, lon: -115.1398 },
  { name: 'Seattle', country: 'USA', lat: 47.6062, lon: -122.3321 },
  { name: 'Chicago', country: 'USA', lat: 41.8781, lon: -87.6298 },
  { name: 'Miami', country: 'USA', lat: 25.7617, lon: -80.1918 },
  { name: 'Toronto', country: 'Canada', lat: 43.6532, lon: -79.3832 },
  { name: 'Vancouver', country: 'Canada', lat: 49.2827, lon: -123.1207 },
  { name: 'Banff', country: 'Canada', lat: 51.1784, lon: -115.5708 },
  { name: 'Sydney', country: 'Australia', lat: -33.8688, lon: 151.2093 },
  { name: 'Melbourne', country: 'Australia', lat: -37.8136, lon: 144.9631 },
  { name: 'Queenstown', country: 'New Zealand', lat: -45.0312, lon: 168.6626 },
  { name: 'Male', country: 'Maldives', lat: 4.1755, lon: 73.5093 },
  { name: 'Doha', country: 'Qatar', lat: 25.2854, lon: 51.531 },
  { name: 'Kathmandu', country: 'Nepal', lat: 27.7172, lon: 85.324 },
  { name: 'Pokhara', country: 'Nepal', lat: 28.2096, lon: 83.9856 },
  { name: 'Colombo', country: 'Sri Lanka', lat: 6.9271, lon: 79.8612 },
];

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const r = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return r * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function resolveOfflinePlaceName(lat?: number | null, lon?: number | null): string {
  if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return '';
  }
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) {
    return '';
  }

  let best: OfflineCityEntry | null = null;
  let bestDist = Infinity;
  for (const city of OFFLINE_CITIES) {
    const dist = haversineKm(lat, lon, city.lat, city.lon);
    if (dist < bestDist) {
      bestDist = dist;
      best = city;
    }
  }

  if (best && bestDist <= 75) {
    return `${best.name}, ${best.country}`;
  }
  return `${lat.toFixed(2)}°, ${lon.toFixed(2)}°`;
}
