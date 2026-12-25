import dev.nauth.NAuth;
import dev.nauth.protocol.SessionMessage;
import java.io.ByteArrayInputStream;
import java.io.DataInputStream;
import java.io.InputStreamReader;
import java.net.*;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.Queue;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.plugin.Plugin;
import org.bukkit.potion.PotionEffect;
import org.bukkit.potion.PotionEffectType;
import org.bukkit.event.player.*;
import org.mockbukkit.mockbukkit.*;
import org.mockbukkit.mockbukkit.entity.PlayerMock;

public class Smoke {
    static final class NetworkPlayer extends PlayerMock {
        int transfers;
        byte[] reply;
        NetworkPlayer(ServerMock server) { super(server, "WebTester"); }

        @Override public void sendPluginMessage(Plugin plugin, String channel, byte[] data) {
            super.sendPluginMessage(plugin, channel, data);
            if (hasPotionEffect(PotionEffectType.BLINDNESS) || getWalkSpeed()==0)
                throw new AssertionError("message before player restoration");
            if (SessionMessage.CHANNEL.equals(channel)) {
                if (reply != null) throw new AssertionError("duplicate grant");
                reply = data;
                return;
            }
            if (!"BungeeCord".equals(channel)) throw new AssertionError("unexpected channel");
            try (var input = new DataInputStream(new ByteArrayInputStream(data))) {
                if (!"Connect".equals(input.readUTF()) || !"hub-2".equals(input.readUTF()) || input.available()!=0)
                    throw new AssertionError("invalid transfer message");
            } catch (java.io.IOException error) { throw new AssertionError(error); }
            if (reply == null) throw new AssertionError("transfer before grant");
            transfers++;
        }
    }
    static Object field(Object o, String name) throws Exception {
        var f = (o instanceof NAuth ? NAuth.class : o.getClass()).getDeclaredField(name);
        f.setAccessible(true);
        return f.get(o);
    }
    public static void main(String[] args) throws Exception {
        runSmoke(false);
        runSmoke(true);
    }
    @SuppressWarnings("unchecked")
    static void runSmoke(boolean proxy) throws Exception {
        var server = MockBukkit.mock();
        try {
            NAuth plugin;
            if (proxy) {
                var settings = YamlConfiguration.loadConfiguration(new InputStreamReader(
                        NAuth.class.getResourceAsStream("/config.yml"), StandardCharsets.UTF_8));
                settings.set("transfer.enabled", true);
                settings.set("transfer.target", "hub-2");
                settings.set("transfer.delay-ticks", 8);
                plugin = MockBukkit.loadWithConfig(NAuth.class, settings);
            } else {
                plugin = MockBukkit.load(NAuth.class);
            }
            for (int i=0; i<100 && !(boolean)field(plugin, "ready"); i++) {
                Thread.sleep(50);
                server.getScheduler().performTicks(2);
            }
            if (!(boolean)field(plugin, "ready")) throw new AssertionError("web not started");
            var p = new NetworkPlayer(server);
            p.setAddress(new InetSocketAddress("127.0.0.1",25565));
            var world = p.getWorld();
            var back = new Location(world, 19.75, 80.5, 29.25, 65, 12);
            world.getBlockAt(19,80,29).setType(Material.STONE_SLAB);
            p.setLocation(back.clone());
            p.setWalkSpeed(0.31f);
            p.setFlySpeed(0.12f);
            p.setCollidable(true);
            var target = new Location(world, 7.5, 90, -4.5);
            world.getBlockAt(7,89,-5).setType(Material.STONE);
            var config = plugin.getConfig();
            config.set("waiting-point.world",world.getName());
            config.set("waiting-point.x",7);
            config.set("waiting-point.y",90);
            config.set("waiting-point.z",-5);
            server.addPlayer(p);
            byte[] nonce = new byte[SessionMessage.NONCE_BYTES];
            if (proxy) server.getMessenger().dispatchIncomingMessage(p, SessionMessage.CHANNEL,
                    SessionMessage.challenge(p.getUniqueId(), nonce));
            if (!p.getLocation().equals(target)) throw new AssertionError("unsafe landing: "+p.getLocation());
            if (!p.hasPotionEffect(PotionEffectType.BLINDNESS) || p.getWalkSpeed()!=0 || p.getFlySpeed()!=0
                    || p.isCollidable()) throw new AssertionError("not frozen");
            p.clearTeleported();
            for (int i = 0; i < 100; ++i) {
                var move = new PlayerMoveEvent(p,target.clone(),target.clone().add(0.25,0.4,0));
                server.getPluginManager().callEvent(move);
                if (!move.isCancelled() || !move.getFrom().equals(target)) throw new AssertionError("movement allowed");
            }
            var look = target.clone();
            look.setYaw(90);
            var head = new PlayerMoveEvent(p,target.clone(),look);
            server.getPluginManager().callEvent(head);
            if (head.isCancelled()) throw new AssertionError("look caused correction");
            var other = new PlayerTeleportEvent(p,target.clone(),back.clone(),PlayerTeleportEvent.TeleportCause.PLUGIN);
            server.getPluginManager().callEvent(other);
            if (!other.isCancelled()) throw new AssertionError("foreign teleport allowed");
            p.removePotionEffect(PotionEffectType.BLINDNESS);
            server.getScheduler().performTicks(15);
            if (p.hasTeleported() || !p.hasPotionEffect(PotionEffectType.BLINDNESS)) throw new AssertionError("maintenance");
            var session = ((Map<?,?>)field(plugin, "pending")).get(p.getUniqueId());
            var token = field(session, "token");
            var cmd = new PlayerCommandPreprocessEvent(p,"/op WebTester");
            server.getPluginManager().callEvent(cmd);
            if(!cmd.isCancelled()) throw new AssertionError("command allowed");
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"retry"});
            server.getScheduler().performTicks(10);
            if (p.transfers != 0 || p.reply != null) throw new AssertionError("unauthenticated transfer");
            var http = HttpClient.newHttpClient();
            var origin = "http://127.0.0.1:8790";
            var request = HttpRequest.newBuilder(URI.create(origin+"/api/session"))
                .header("Origin",origin).header("Content-Type","application/json")
                .POST(HttpRequest.BodyPublishers.ofString("{\"ticket\":\""+token+"\"}")).build();
            var reply=http.send(request,HttpResponse.BodyHandlers.ofString());
            System.out.println(reply.statusCode()+" "+reply.body());
            if(!reply.body().contains("WebTester")) throw new AssertionError("missing session");
            p.disconnect();
            Thread.sleep(150);
            if(http.send(request,HttpResponse.BodyHandlers.ofString()).statusCode()!=410) throw new AssertionError("stale link");
            if (p.hasPotionEffect(PotionEffectType.BLINDNESS) || p.getWalkSpeed()!=.31f
                    || p.getFlySpeed()!=.12f || !p.isCollidable()) throw new AssertionError("quit cleanup");
            if (!p.reconnect()) throw new AssertionError("reconnect failed");
            nonce[0] = 42;
            byte[] challenge = SessionMessage.challenge(p.getUniqueId(), nonce);
            if (proxy) server.getMessenger().dispatchIncomingMessage(p, SessionMessage.CHANNEL, challenge);
            var second = ((Map<?,?>)field(plugin, "pending")).get(p.getUniqueId());
            var peer = new PlayerMock(server, "SecondTester");
            peer.setAddress(new InetSocketAddress("127.0.0.1",25566));
            peer.addPotionEffect(new PotionEffect(PotionEffectType.BLINDNESS, 300, 2));
            server.addPlayer(peer);
            if (p.canSee(peer) || peer.canSee(p)) throw new AssertionError("waiting players overlap");
            var replies = (Queue<String>)field(field(plugin, "web"), "replies");
            // Simulate the authenticated web response at the game-side IPC boundary.
            replies.add("PASS "+p.getUniqueId()+" "+token);
            server.getScheduler().performTicks(2);
            if (!p.getLocation().equals(target) || p.reply != null) throw new AssertionError("stale session accepted");
            replies.add("PASS "+p.getUniqueId()+" "+field(second, "token"));
            server.getScheduler().performTicks(2);
            if (!p.getLocation().equals(back)) throw new AssertionError("return failed: "+p.getLocation());
            if (!p.canSee(peer) || !peer.canSee(p)) throw new AssertionError("visibility not restored");
            if (p.hasPotionEffect(PotionEffectType.BLINDNESS) || p.getWalkSpeed()!=.31f
                    || p.getFlySpeed()!=.12f || !p.isCollidable()) throw new AssertionError("release cleanup");
            if (p.transfers != 0) throw new AssertionError("transfer delay ignored");
            if (!java.util.Arrays.equals(p.reply, proxy ? SessionMessage.reply(p.getUniqueId(), challenge) : null))
                throw new AssertionError("wrong Velocity session");
            server.getScheduler().performTicks(10);
            if (p.transfers != (proxy ? 1 : 0)) throw new AssertionError("unexpected transfer count "+p.transfers);
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"retry"});
            server.getScheduler().performTicks(105);
            if (p.transfers != (proxy ? 1 : 0)) throw new AssertionError("retry cooldown ignored");
            var walk = new PlayerMoveEvent(p,back.clone(),back.clone().add(1,0,0));
            server.getPluginManager().callEvent(walk);
            if (walk.isCancelled()) throw new AssertionError("still locked after pass");
            p.setOp(true);
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"setspawn"});
            if (config.getInt("waiting-point.x")!=7) throw new AssertionError("slab accepted");
            world.getBlockAt(19,80,29).setType(Material.STONE);
            p.setLocation(new Location(world,19.1,81,29.2));
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"setspawn"});
            if (config.getInt("waiting-point.x")!=19 || config.getInt("waiting-point.y")!=81)
                throw new AssertionError("safe point rejected");
            world.getBlockAt(7,89,-5).setType(Material.STONE_SLAB);
            server.getScheduler().performTicks(12);
            if (peer.isOnline()) throw new AssertionError("unsafe waiting area kept in use");
            if (peer.getPotionEffect(PotionEffectType.BLINDNESS).getAmplifier()!=2)
                throw new AssertionError("previous blindness lost");
            if (proxy) {
                plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"retry"});
                server.getScheduler().performTicks(10);
                if (p.transfers != 2) throw new AssertionError("retry not sent");
                server.getScheduler().performTicks(105);
                plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"retry"});
                p.disconnect();
                server.getScheduler().performTicks(12);
                if (p.transfers != 2) throw new AssertionError("transfer after quit");
            }
            System.out.println("Smoke OK (proxy="+proxy+")");
        } finally { MockBukkit.unmock(); }
    }
}
