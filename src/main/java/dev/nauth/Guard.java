package dev.nauth;

import org.bukkit.Location;
import org.bukkit.entity.*;
import org.bukkit.event.*;
import org.bukkit.event.block.*;
import org.bukkit.event.entity.*;
import org.bukkit.event.inventory.*;
import org.bukkit.event.player.*;
import org.bukkit.event.server.TabCompleteEvent;
import org.bukkit.event.vehicle.VehicleEnterEvent;
import org.bukkit.projectiles.ProjectileSource;

final class Guard implements Listener {
    private final NAuth plugin;
    Guard(NAuth plugin) { this.plugin = plugin; }

    private boolean locked(Entity entity) {
        return entity instanceof Player && plugin.locked((Player) entity);
    }

    private void block(Cancellable event, Entity entity) {
        if (locked(entity)) event.setCancelled(true);
    }

    @EventHandler(priority = EventPriority.LOWEST)
    public void command(PlayerCommandPreprocessEvent e) {
        if (!locked(e.getPlayer())) return;
        e.setCancelled(true);
        if (e.getMessage().trim().equalsIgnoreCase("/nauth")) {
            plugin.onCommand(e.getPlayer(), plugin.getCommand("nauth"), "nauth", new String[0]);
        } else e.getPlayer().sendMessage("§e请先完成网页验证，输入 /nauth 查看链接。");
    }

    @EventHandler(priority = EventPriority.LOWEST)
    public void chat(AsyncPlayerChatEvent e) { block(e, e.getPlayer()); }
    @EventHandler(priority = EventPriority.HIGHEST, ignoreCancelled = true)
    public void finalCommand(PlayerCommandPreprocessEvent e) { block(e, e.getPlayer()); }
    @EventHandler(priority = EventPriority.HIGHEST, ignoreCancelled = true)
    public void finalChat(AsyncPlayerChatEvent e) { block(e, e.getPlayer()); }
    @EventHandler(priority = EventPriority.HIGHEST)
    public void commands(PlayerCommandSendEvent e) {
        if (locked(e.getPlayer())) e.getCommands().removeIf(name -> !"nauth".equalsIgnoreCase(name));
    }
    @EventHandler(priority = EventPriority.HIGHEST)
    public void complete(TabCompleteEvent e) {
        if (e.getSender() instanceof Player && locked((Player) e.getSender())) {
            e.getCompletions().clear();
            e.setCancelled(true);
        }
    }
    @EventHandler(priority = EventPriority.HIGHEST)
    public void move(PlayerMoveEvent e) {
        if (e instanceof PlayerTeleportEvent || !locked(e.getPlayer()) || e.getTo() == null) return;
        Location anchor = plugin.anchor(e.getPlayer());
        if (anchor == null) { e.setCancelled(true); return; }
        Location to = e.getTo();
        if (anchor.getWorld().equals(to.getWorld()) && anchor.distanceSquared(to) < 0.000001) return;
        // Bukkit returns a cancelled move to "from". Never issue another teleport from this event.
        Location back = anchor.clone();
        back.setYaw(to.getYaw());
        back.setPitch(to.getPitch());
        e.setFrom(back);
        e.setCancelled(true);
    }
    @EventHandler(priority = EventPriority.HIGHEST)
    public void teleport(PlayerTeleportEvent e) {
        if (!plugin.allowsTeleport(e)) block(e, e.getPlayer());
    }
    @EventHandler public void flight(PlayerToggleFlightEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void glide(EntityToggleGlideEvent e) { if (e.isGliding()) block(e, e.getEntity()); }
    @EventHandler public void velocity(PlayerVelocityEvent e) {
        if (e.getVelocity().lengthSquared() > 0) block(e, e.getPlayer());
    }
    @EventHandler public void portal(PlayerPortalEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void interact(PlayerInteractEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void useEntity(PlayerInteractEntityEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void useAt(PlayerInteractAtEntityEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void armor(PlayerArmorStandManipulateEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void mount(VehicleEnterEvent e) { block(e, e.getEntered()); }
    @EventHandler public void place(BlockPlaceEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void destroy(BlockBreakEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void sign(SignChangeEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void fill(PlayerBucketFillEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void empty(PlayerBucketEmptyEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void lectern(PlayerTakeLecternBookEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void fish(PlayerFishEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void bed(PlayerBedEnterEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void shear(PlayerShearEntityEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void leash(PlayerLeashEntityEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void unleash(PlayerUnleashEntityEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void bow(EntityShootBowEvent e) { block(e, e.getEntity()); }
    @EventHandler public void drop(PlayerDropItemEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void pickup(EntityPickupItemEvent e) { block(e, e.getEntity()); }
    @EventHandler public void book(PlayerEditBookEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void swap(PlayerSwapHandItemsEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void held(PlayerItemHeldEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void death(PlayerDeathEvent e) {
        if (locked(e.getEntity())) e.getDrops().removeIf(plugin::loginMap);
    }
    @EventHandler public void consume(PlayerItemConsumeEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void open(InventoryOpenEvent e) { block(e, e.getPlayer()); }
    @EventHandler public void click(InventoryClickEvent e) { block(e, e.getWhoClicked()); }
    @EventHandler public void drag(InventoryDragEvent e) { block(e, e.getWhoClicked()); }
    @EventHandler public void creative(InventoryCreativeEvent e) { block(e, e.getWhoClicked()); }
    @EventHandler public void hunger(FoodLevelChangeEvent e) { block(e, e.getEntity()); }
    @EventHandler public void target(EntityTargetEvent e) { block(e, e.getTarget()); }
    @EventHandler public void launch(ProjectileLaunchEvent e) {
        ProjectileSource shooter = e.getEntity().getShooter();
        if (shooter instanceof Player) block(e, (Player) shooter);
    }
    @EventHandler public void damage(EntityDamageEvent e) {
        block(e, e.getEntity());
        if (e instanceof EntityDamageByEntityEvent) {
            Entity attacker = ((EntityDamageByEntityEvent) e).getDamager();
            block(e, attacker);
            if (attacker instanceof Projectile) {
                ProjectileSource shooter = ((Projectile) attacker).getShooter();
                if (shooter instanceof Player) block(e, (Player) shooter);
            }
        }
    }
}
