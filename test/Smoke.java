import dev.nauth.NAuth;
import java.net.*;
import java.net.http.*;
import java.util.Map;
import java.util.Queue;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.potion.PotionEffect;
import org.bukkit.potion.PotionEffectType;
import org.bukkit.event.player.*;
import org.mockbukkit.mockbukkit.*;
import org.mockbukkit.mockbukkit.entity.PlayerMock;

public class Smoke {
    static Object field(Object o, String name) throws Exception {
        var f = (o instanceof NAuth ? NAuth.class : o.getClass()).getDeclaredField(name);
        f.setAccessible(true);
        return f.get(o);
    }
    @SuppressWarnings("unchecked")
    public static void main(String[] args) throws Exception {
        var server = MockBukkit.mock();
        try {
            var plugin = MockBukkit.load(NAuth.class);
            for (int i=0; i<100 && !(boolean)field(plugin, "ready"); i++) {
                Thread.sleep(50);
                server.getScheduler().performTicks(2);
            }
            if (!(boolean)field(plugin, "ready")) throw new AssertionError("web not started");
            var p = new PlayerMock(server,"WebTester");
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
            if (!p.getLocation().equals(target)) throw new AssertionError("stale session accepted");
            replies.add("PASS "+p.getUniqueId()+" "+field(second, "token"));
            server.getScheduler().performTicks(2);
            if (!p.getLocation().equals(back)) throw new AssertionError("return failed: "+p.getLocation());
            if (!p.canSee(peer) || !peer.canSee(p)) throw new AssertionError("visibility not restored");
            if (p.hasPotionEffect(PotionEffectType.BLINDNESS) || p.getWalkSpeed()!=.31f
                    || p.getFlySpeed()!=.12f || !p.isCollidable()) throw new AssertionError("release cleanup");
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
            System.out.println("Smoke OK");
        } finally { MockBukkit.unmock(); }
    }
}
