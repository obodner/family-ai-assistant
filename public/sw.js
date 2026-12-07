self.addEventListener("push", (event) => {
  let payload = {
    title: "העוזר המשפחתי",
    body: "יש לך תשובה חדשה",
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && parsed.title && parsed.body) {
        payload = parsed;
      }
    } catch (_err) {
      // Ignore malformed push payload
    }
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/logo.png",
      badge: "/logo.png",
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({type: "window"}).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          return client.focus();
        }
      }
      return self.clients.openWindow("/");
    })
  );
});
