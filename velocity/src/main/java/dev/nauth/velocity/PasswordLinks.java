package dev.nauth.velocity;

import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.event.ClickEvent;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.format.TextDecoration;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

/** Only the configured origin can receive the per-connection credential. Never follow redirects. */
final class PasswordLinks {
    private final URI endpoint;
    private final HttpClient client;

    PasswordLinks(String origin) {
        URI uri = URI.create(origin);
        boolean local = "127.0.0.1".equals(uri.getHost()) || "localhost".equals(uri.getHost()) || "[::1]".equals(uri.getHost());
        if (uri.getHost() == null || uri.getUserInfo() != null || uri.getQuery() != null || uri.getFragment() != null
                || !(uri.getPath().isEmpty() || uri.getPath().equals("/"))
                || !("https".equals(uri.getScheme()) || local && "http".equals(uri.getScheme())))
            throw new IllegalArgumentException("Invalid public-url");
        endpoint = uri.resolve("/api/proxy-password");
        client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).followRedirects(HttpClient.Redirect.NEVER).build();
    }

    private HttpRequest request(UUID id, String key, String operation) {
        String json = "{\"uuid\":\"" + id + "\",\"operation\":\"" + operation + "\"}";
        return HttpRequest.newBuilder(endpoint).timeout(Duration.ofSeconds(5))
                .header("Content-Type", "application/json").header("Authorization", "Bearer " + key)
                .POST(HttpRequest.BodyPublishers.ofString(json)).build();
    }

    CompletableFuture<Component> open(UUID id, String key) {
        return client.sendAsync(request(id, key, "open"), HttpResponse.BodyHandlers.ofString()).thenApply(response -> {
            if (response.statusCode() != 200 || !response.body().matches("[A-Za-z0-9_-]{43}"))
                throw new IllegalStateException("无法生成改密链接");
            String url = endpoint.resolve("/#" + response.body()).toString();
            return Component.text("[nAuth] 请勿转发链接或在聊天栏输入密码。")
                    .append(Component.text("【点击修改密码】", NamedTextColor.AQUA, TextDecoration.UNDERLINED)
                            .clickEvent(ClickEvent.openUrl(url)));
        });
    }

    void revoke(UUID id, String key) {
        client.sendAsync(request(id, key, "close"), HttpResponse.BodyHandlers.discarding());
    }
}
