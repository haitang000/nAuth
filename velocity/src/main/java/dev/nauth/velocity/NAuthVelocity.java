package dev.nauth.velocity;

import com.google.inject.Inject;
import com.velocitypowered.api.event.ResultedEvent;
import com.velocitypowered.api.event.Subscribe;
import com.velocitypowered.api.event.command.CommandExecuteEvent;
import com.velocitypowered.api.event.connection.DisconnectEvent;
import com.velocitypowered.api.event.connection.LoginEvent;
import com.velocitypowered.api.event.connection.PluginMessageEvent;
import com.velocitypowered.api.event.connection.PreTransferEvent;
import com.velocitypowered.api.event.player.KickedFromServerEvent;
import com.velocitypowered.api.event.player.PlayerChooseInitialServerEvent;
import com.velocitypowered.api.event.player.ServerConnectedEvent;
import com.velocitypowered.api.event.player.ServerPostConnectEvent;
import com.velocitypowered.api.event.player.ServerPreConnectEvent;
import com.velocitypowered.api.event.proxy.ProxyInitializeEvent;
import com.velocitypowered.api.plugin.annotation.DataDirectory;
import com.velocitypowered.api.proxy.Player;
import com.velocitypowered.api.proxy.ProxyServer;
import com.velocitypowered.api.proxy.ServerConnection;
import com.velocitypowered.api.proxy.messages.MinecraftChannelIdentifier;
import com.velocitypowered.api.proxy.server.RegisteredServer;
import dev.nauth.protocol.SessionMessage;
import net.kyori.adventure.text.Component;
import org.slf4j.Logger;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Map;
import java.util.Properties;

public final class NAuthVelocity {
    static final MinecraftChannelIdentifier CHANNEL = MinecraftChannelIdentifier.from(SessionMessage.CHANNEL);
    private static final Component LOCKED = Component.text("[nAuth] 请先在登录服完成网页验证。");
    private static final Component UNAVAILABLE = Component.text("[nAuth] 登录服不可用，请稍后重试。");
    private final ProxyServer proxy;
    private final Logger logger;
    private final Path directory;
    private final SecureRandom random = new SecureRandom();
    private volatile RegisteredServer auth;

    // Key by the actual proxy connection, even if two players have the same UUID during reconnect.
    private interface State {}
    private record Pending(ServerConnection backend, byte[] expected) implements State {}
    private static final class Verified implements State {
        final String key;
        long nextRequest;
        Verified(byte[] proof) { key = SessionMessage.passwordKey(proof); }
    }
    private final Map<Player, State> sessions = Collections.synchronizedMap(new IdentityHashMap<>());
    private volatile PasswordLinks passwords;

    @Inject
    public NAuthVelocity(ProxyServer proxy, Logger logger, @DataDirectory Path directory) {
        this.proxy = proxy;
        this.logger = logger;
        this.directory = directory;
    }

    @Subscribe
    public void initialize(ProxyInitializeEvent event) {
        try {
            proxy.getChannelRegistrar().register(CHANNEL);
            Files.createDirectories(directory);
            Path config = directory.resolve("config.properties");
            if (Files.notExists(config)) {
                try (var defaults = getClass().getResourceAsStream("/config.properties")) {
                    Files.copy(defaults, config);
                }
            }
            Properties settings = new Properties();
            try (var reader = Files.newBufferedReader(config, StandardCharsets.UTF_8)) {
                settings.load(reader);
            }
            String name = settings.getProperty("auth-server", "").trim();
            auth = proxy.getServer(name).orElseThrow(() -> new IllegalArgumentException("未知登录服 " + name));
            logger.info("nAuth 已启用，未验证玩家只能进入 {}", name);
            String origin = settings.getProperty("public-url", "").trim();
            if (!origin.isEmpty()) {
                try {
                    passwords = new PasswordLinks(origin);
                } catch (IllegalArgumentException ex) {
                    logger.error("跨服改密未启用，请检查 public-url。");
                }
            }
        } catch (IOException | RuntimeException ex) {
            logger.error("nAuth 初始化失败，拒绝新连接。请检查 config.properties 和 velocity.toml 并重启。", ex);
        }
    }

    private boolean verified(Player player) {
        return sessions.get(player) instanceof Verified;
    }

    @Subscribe(priority = Short.MIN_VALUE)
    public void login(LoginEvent event) {
        if (auth == null) event.setResult(ResultedEvent.ComponentResult.denied(UNAVAILABLE));
    }

    @Subscribe(priority = Short.MIN_VALUE)
    public void initial(PlayerChooseInitialServerEvent event) {
        if (auth == null) event.getPlayer().disconnect(UNAVAILABLE);
        else event.setInitialServer(auth);
    }

    @Subscribe(priority = Short.MIN_VALUE)
    public void connect(ServerPreConnectEvent event) {
        // Inspect the effective destination after redirects from other plugins.
        RegisteredServer target = event.getResult().getServer().orElse(null);
        if (target == null || target == auth || verified(event.getPlayer())) return;
        event.setResult(ServerPreConnectEvent.ServerResult.denied());
        event.getPlayer().sendMessage(LOCKED);
    }

    @Subscribe(priority = Short.MIN_VALUE)
    public void command(CommandExecuteEvent event) {
        if (!(event.getCommandSource() instanceof Player player) || !event.getResult().isAllowed()) return;
        String command = event.getResult().getCommand().orElse(event.getCommand()).strip();
        if (!verified(player)) {
            // Check both the original and the final command. Only Bukkit should handle the login link.
            if (command.equalsIgnoreCase("nauth") && event.getCommand().strip().equalsIgnoreCase("nauth")) {
                event.setResult(CommandExecuteEvent.CommandResult.forwardToServer());
            } else {
                event.setResult(CommandExecuteEvent.CommandResult.denied());
                player.sendMessage(LOCKED);
            }
            return;
        }
        String[] args = command.split("\\s+", 3);
        String name = args[0];
        if (name.equalsIgnoreCase("nauth") && args.length >= 2 && args[1].equalsIgnoreCase("changepassword")) {
            if (player.getCurrentServer().map(ServerConnection::getServer).orElse(null) == auth) return;
            event.setResult(CommandExecuteEvent.CommandResult.denied());
            if (!(sessions.get(player) instanceof Verified current)) player.sendMessage(LOCKED);
            else if (args.length != 2) player.sendMessage(Component.text("请只输入 /nauth changepassword，密码请在网页中输入。"));
            else if (passwords == null) player.sendMessage(Component.text("[nAuth] 跨服改密未配置，请联系服主设置 public-url。"));
            else requestPasswordLink(player, current);
            return;
        }
    }

    private void requestPasswordLink(Player player, Verified current) {
        synchronized (current) {
            long now = System.currentTimeMillis();
            if (now < current.nextRequest) {
                player.sendMessage(Component.text("[nAuth] 请稍后再获取新链接。"));
                return;
            }
            current.nextRequest = now + 5000;
        }
        passwords.open(player.getUniqueId(), current.key).whenComplete((link, error) -> {
            if (player.isActive() && sessions.get(player) == current)
                player.sendMessage(error == null ? link : Component.text("[nAuth] 无法获取改密链接，请稍后再试或重新连接。"));
        });
    }

    private void clear(Player player) {
        if (sessions.remove(player) instanceof Verified current && passwords != null)
            passwords.revoke(player.getUniqueId(), current.key);
    }

    @Subscribe(priority = Short.MIN_VALUE)
    public void transfer(PreTransferEvent event) {
        if (!verified(event.player())) event.setResult(PreTransferEvent.TransferResult.denied());
    }

    @Subscribe(priority = Short.MIN_VALUE)
    public void kick(KickedFromServerEvent event) {
        if (verified(event.getPlayer())) return;
        Component reason = event.getServerKickReason().orElse(UNAVAILABLE);
        event.setResult(KickedFromServerEvent.DisconnectPlayer.create(reason));
    }

    @Subscribe(priority = Short.MAX_VALUE)
    public void connected(ServerConnectedEvent event) {
        Player player = event.getPlayer();
        if (event.getServer() == auth) clear(player);
        else if (!verified(player)) player.disconnect(LOCKED);
    }

    @Subscribe
    public void challenge(ServerPostConnectEvent event) {
        Player player = event.getPlayer();
        ServerConnection backend = player.getCurrentServer().orElse(null);
        if (backend == null || backend.getServer() != auth) return;
        byte[] nonce = new byte[SessionMessage.NONCE_BYTES];
        random.nextBytes(nonce);
        byte[] request = SessionMessage.challenge(player.getUniqueId(), nonce);
        Pending pending = new Pending(backend, SessionMessage.reply(player.getUniqueId(), request));
        synchronized (sessions) {
            if (!player.isActive() || player.getCurrentServer().orElse(null) != backend
                    || sessions.containsKey(player)) return;
            sessions.put(player, pending);
        }
        if (!backend.sendPluginMessage(CHANNEL, request) && sessions.remove(player, pending)) {
            player.disconnect(UNAVAILABLE);
        }
    }

    @Subscribe(priority = Short.MAX_VALUE)
    public void message(PluginMessageEvent event) {
        if (!CHANNEL.equals(event.getIdentifier())) return;
        event.setResult(PluginMessageEvent.ForwardResult.handled());
        if (!(event.getSource() instanceof ServerConnection backend) || backend.getServer() != auth) return;
        Player player = backend.getPlayer();
        if (!(sessions.get(player) instanceof Pending pending) || pending.backend() != backend || event.getTarget() != player
                || !player.isActive() || player.getCurrentServer().orElse(null) != backend
                || !MessageDigest.isEqual(pending.expected(), event.getData())) return;
        sessions.replace(player, pending, new Verified(pending.expected()));
    }

    @Subscribe
    public void disconnect(DisconnectEvent event) {
        clear(event.getPlayer());
    }
}
