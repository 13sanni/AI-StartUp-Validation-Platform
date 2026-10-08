// Central API configuration — all fetch calls should use this base URL
export const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';

export function getAuthToken() {
  try {
    return localStorage.getItem('token');
  } catch {
    return null;
  }
}

export function getAuthHeaders() {
  const token = getAuthToken();
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}
