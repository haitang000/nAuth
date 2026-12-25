package dev.nauth.velocity;

import com.velocitypowered.api.event.command.CommandExecuteEvent;
import com.velocitypowered.api.event.connection.*;
import com.velocitypowered.api.event.player.*;
import com.velocitypowered.api.event.proxy.ProxyInitializeEvent;
import com.velocitypowered.api.proxy.Player;
import com.velocitypowered.api.proxy.ProxyServer;
import com.velocitypowered.api.proxy.ServerConnection;
import com.velocitypowered.api.proxy.messages.ChannelRegistrar;
import com.velocitypowered.api.proxy.server.RegisteredServer;
import dev.nauth.protocol.SessionMessage;
import net.kyori.adventure.text.Component;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.mockito.ArgumentCaptor;
import org.slf4j.Logger;

import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Optional;
import java.util.UUID;

import static dev.nauth.velocity.NAuthVelocity.CHANNEL;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class NAuthVelocityTest {
    private final ProxyServer proxy = mock(ProxyServer.class);
    private final RegisteredServer auth = mock(RegisteredServer.class);
    private final RegisteredServer lobby = mock(RegisteredServer.class);
    private final Player player = mock(Player.class);
    private final UUID id = UUID.randomUUID();
    private NAuthVelocity plugin;
    private ServerConnection backend;
    @TempDir Path directory;

    @BeforeEach void initialize() {
        when(proxy.getChannelRegistrar()).thenReturn(mock(ChannelRegistrar.class));
        when(proxy.getServer("auth")).thenReturn(Optional.of(auth));
        when(player.getUniqueId()).thenReturn(id);
        when(player.isActive()).thenReturn(true);
        plugin = new NAuthVelocity(proxy, mock(Logger.class), directory);
        plugin.initialize(new ProxyInitializeEvent());
    }

    private byte[] join() {
        backend = mock(ServerConnection.class);
        when(player.getCurrentServer()).thenReturn(Optional.of(backend));
        when(backend.getServer()).thenReturn(auth);
        when(backend.getPlayer()).thenReturn(player);
        when(backend.sendPluginMessage(eq(CHANNEL), any(byte[].class))).thenReturn(true);
        plugin.connected(new ServerConnectedEvent(player, auth, null));
        plugin.challenge(new ServerPostConnectEvent(player, null));
        var packet = ArgumentCaptor.forClass(byte[].class);
        verify(backend).sendPluginMessage(eq(CHANNEL), packet.capture());
        return SessionMessage.reply(id, packet.getValue());
    }

    private void consume(PluginMessageEvent event) {
        plugin.message(event);
        assertFalse(event.getResult().isAllowed());
    }

    private boolean allowed(Player p, RegisteredServer destination) {
        var event = new ServerPreConnectEvent(p, destination, auth);
        plugin.connect(event);
        return event.getResult().isAllowed();
    }

    @Test void forceAuthAndBlockRedirectsCommandsAndTransfers() {
        var initial = new PlayerChooseInitialServerEvent(player, lobby);
        plugin.initial(initial);
        assertSame(auth, initial.getInitialServer().orElseThrow());
        assertTrue(allowed(player, auth));
        assertFalse(allowed(player, lobby));
        var redirect = new ServerPreConnectEvent(player, auth, null);
        redirect.setResult(ServerPreConnectEvent.ServerResult.allowed(lobby));
        plugin.connect(redirect);
        assertFalse(redirect.getResult().isAllowed());
        var command = new CommandExecuteEvent(player, "Server lobby");
        plugin.command(command);
        assertFalse(command.getResult().isAllowed());
        var nauth = new CommandExecuteEvent(player, "nauth");
        plugin.command(nauth);
        assertTrue(nauth.getResult().isAllowed());
        var transfer = new PreTransferEvent(player, new InetSocketAddress("127.0.0.1", 25566));
        plugin.transfer(transfer);
        assertFalse(transfer.getResult().isAllowed());
        plugin.connected(new ServerConnectedEvent(player, lobby, auth));
        verify(player).disconnect(any(Component.class));
    }

    @Test void ignoreForgedClientWrongServerAndWrongSession() {
        byte[] pass = join();
        consume(new PluginMessageEvent(player, backend, CHANNEL, pass));
        assertFalse(allowed(player, lobby));
        consume(new PluginMessageEvent(backend, mock(Player.class), CHANNEL, pass));
        when(backend.getServer()).thenReturn(lobby);
        consume(new PluginMessageEvent(backend, player, CHANNEL, pass));
        when(backend.getServer()).thenReturn(auth);
        consume(new PluginMessageEvent(backend, player, CHANNEL, new byte[0]));
        byte[] wrong = pass.clone();
        wrong[wrong.length - 1] ^= 1;
        consume(new PluginMessageEvent(backend, player, CHANNEL, wrong));
        assertFalse(allowed(player, lobby));
        consume(new PluginMessageEvent(backend, player, CHANNEL, pass));
        assertTrue(allowed(player, lobby));
        plugin.connected(new ServerConnectedEvent(player, lobby, auth));
        verify(player, never()).disconnect(any(Component.class));
        var command = new CommandExecuteEvent(player, "server lobby");
        plugin.command(command);
        assertTrue(command.getResult().isAllowed());
    }

    @Test void rejoiningAuthOrReconnectingRequiresFreshProof() {
        byte[] pass = join();
        ServerConnection previous = backend;
        consume(new PluginMessageEvent(previous, player, CHANNEL, pass));
        assertTrue(allowed(player, lobby));
        var replacement = mock(Player.class);
        when(replacement.getUniqueId()).thenReturn(id);
        assertFalse(allowed(replacement, lobby));
        byte[] next = join();
        assertFalse(allowed(player, lobby));
        consume(new PluginMessageEvent(previous, player, CHANNEL, next));
        consume(new PluginMessageEvent(backend, player, CHANNEL, pass));
        assertFalse(allowed(player, lobby));
        consume(new PluginMessageEvent(backend, player, CHANNEL, next));
        assertTrue(allowed(player, lobby));
        plugin.disconnect(new DisconnectEvent(player, DisconnectEvent.LoginStatus.SUCCESSFUL_LOGIN));
        consume(new PluginMessageEvent(backend, player, CHANNEL, next));
        assertFalse(allowed(player, lobby));
    }

    @Test void noFallbackOnKickOrInvalidConfig() throws Exception {
        var kick = new KickedFromServerEvent(player, auth, Component.text("offline"), false,
                KickedFromServerEvent.RedirectPlayer.create(lobby));
        plugin.kick(kick);
        assertInstanceOf(KickedFromServerEvent.DisconnectPlayer.class, kick.getResult());
        Files.writeString(directory.resolve("config.properties"), "auth-server=missing");
        plugin = new NAuthVelocity(proxy, mock(Logger.class), directory);
        plugin.initialize(new ProxyInitializeEvent());
        var login = new LoginEvent(player);
        plugin.login(login);
        assertFalse(login.getResult().isAllowed());
        assertFalse(allowed(player, lobby));
        assertFalse(allowed(player, auth));
    }
}
