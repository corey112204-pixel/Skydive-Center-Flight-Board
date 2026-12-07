export type State = Record<string, any[]>;
async function request(path: string, options: RequestInit = {}) {
  const token = localStorage.getItem("sdg_session");
  const res = await fetch("/api" + path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });
  const data = await res.json();
  if (res.status === 401 && path !== "/auth/login")
    localStorage.removeItem("sdg_session");
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}
export const api = {
  login: async (email: string, password: string) => {
    const data = await request("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    localStorage.setItem("sdg_session", data.token);
    return data.user;
  },
  logout: async () => {
    try {
      await request("/auth/logout", { method: "POST" });
    } finally {
      localStorage.removeItem("sdg_session");
    }
  },
  state: () => request("/state"),
  weeklyReport: (start?: string) =>
    request("/reports/weekly" + (start ? `?start=${encodeURIComponent(start)}` : "")),
  changePassword: (password: string) =>
    request("/auth/password", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  image: async (resource: "aircraft" | "documents", id: string) => {
    const token = localStorage.getItem("sdg_session");
    const res = await fetch(
      `/api/${resource}/${encodeURIComponent(id)}/image`,
      { headers: token ? { authorization: `Bearer ${token}` } : {} },
    );
    if (res.status === 401 && typeof localStorage !== "undefined")
      localStorage.removeItem("sdg_session");
    if (!res.ok) {
      let message = "Image could not be loaded";
      try {
        const data = await res.json();
        if (data.error) message = data.error;
      } catch {
        /* non-JSON error body */
      }
      throw new Error(message);
    }
    return res.blob();
  },
  create: (r: string, d: any) =>
    request("/" + r, { method: "POST", body: JSON.stringify(d) }),
  update: (r: string, id: string, d: any) =>
    request(`/${r}/${id}`, { method: "PUT", body: JSON.stringify(d) }),
  archive: (r: string, id: string) =>
    request(`/${r}/${id}`, { method: "DELETE" }),
  createSquawk: (d: any) =>
    request("/squawks", {
      method: "POST",
      body: JSON.stringify(d),
    }),
  updateSquawk: (id: string, d: any) =>
    request(`/squawks/${id}`, {
      method: "PUT",
      body: JSON.stringify(d),
    }),
  submitFlight: (d: any) =>
    request("/flight_records", {
      method: "POST",
      body: JSON.stringify(d),
    }),
  updateFlight: (id: string, d: any) =>
    request(`/flight_records/${id}`, {
      method: "PUT",
      body: JSON.stringify(d),
    }),
  replaceEngineComponent: (id: string, d: any) =>
    request(`/engine_components/${id}/replace`, {
      method: "POST",
      body: JSON.stringify(d),
    }),
  completeMaintenance: (id: string, notes = "") =>
    request(`/maintenance/${id}/complete`, {
      method: "POST",
      body: JSON.stringify({ notes }),
    }),
  createTimeOff: (d: any) =>
    request("/timeoff", {
      method: "POST",
      body: JSON.stringify(d),
    }),
  uploadDocument: (d: any) =>
    request("/documents", {
      method: "POST",
      body: JSON.stringify(d),
    }),
  decideTimeOff: (id: string, status: string) =>
    request(`/timeoff/${id}`, {
      method: "POST",
      body: JSON.stringify({ status }),
    }),
  createUser: (d: any) =>
    request("/users", { method: "POST", body: JSON.stringify(d) }),
  updateUser: (id: string, d: any) =>
    request(`/users/${id}`, { method: "PUT", body: JSON.stringify(d) }),
  readNotification: (id: string) =>
    request(`/notifications/${id}/read`, { method: "POST" }),
  readAllNotifications: () =>
    request("/notifications/read-all", { method: "POST" }),
  pushPublicKey: () => request("/push/public-key"),
  pushStatus: () => request("/push/status"),
  subscribePush: (subscription: PushSubscriptionJSON) =>
    request("/push/subscribe", {
      method: "POST",
      body: JSON.stringify({ subscription }),
    }),
  unsubscribePush: (endpoint?: string) =>
    request("/push/unsubscribe", {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    }),
};
